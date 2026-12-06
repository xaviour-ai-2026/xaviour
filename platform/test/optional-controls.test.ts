/*
 * The pendingApproval toggles, asserted against the code that actually reads them.
 *
 * WHY THIS FILE SHRANK. Phase 4C reversed the created-network design: the app
 * imports the account's existing VPC and load balancer instead of building them.
 * Three of the four toggles were properties of resources this app no longer
 * creates — VPC flow logs and the resolver DNS firewall attach to a VPC that is
 * now somebody else's resource, and ALB access logs are a setting on a load
 * balancer this app does not own. Their implementations went with the network
 * and compute stacks, and the tests that exercised them went with them.
 *
 * Those tests are DELETED rather than rewritten. Turning flowLogs on today
 * renders no flow log at all, so "the flow log exists when the toggle is on"
 * could only be kept by weakening it until it proved nothing while still
 * reporting green — the exact failure mode the earlier version of this file
 * existed to avoid.
 *
 * containerInsights is the one toggle with an implementation left (the ECS
 * cluster in the Foundation stack), so it is asserted on both sides: off in the
 * approved default, on in a variant assembly that lives only inside this test
 * and changes nothing for anyone. The other three are pinned as INERT, so that
 * "those do nothing" is a fact the suite proves rather than a claim in a comment
 * a reviewer has to take on trust before flipping one.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { fixtureEnvironment } from "../config/environments";
import { clusterName } from "../config/naming";
import {
  STACK_COMPONENTS,
  rawTemplate,
  resourcesOfType,
  synthesizeProdVariant,
  templatesOf,
  type CfnResource,
  type CfnTemplate,
} from "./synth";

/** The one live toggle, on. Everything else stays at the approved default. */
const insightsOn = synthesizeProdVariant({
  pendingApproval: { flowLogs: false, albAccessLogs: false, containerInsights: true, dnsFirewall: false },
});

/**
 * The three toggles the reused network left behind, on — and containerInsights
 * deliberately OFF, so any difference from the default assembly is attributable
 * to those three and to nothing else.
 */
const strandedOn = synthesizeProdVariant({
  pendingApproval: { flowLogs: true, albAccessLogs: true, containerInsights: false, dnsFirewall: true },
});

function resourcesIn(
  assembly: ReturnType<typeof synthesizeProdVariant>,
  type: string,
): Array<{ stack: string; logicalId: string; resource: CfnResource }> {
  const found: Array<{ stack: string; logicalId: string; resource: CfnResource }> = [];
  for (const [stack, template] of templatesOf(assembly)) {
    for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
      if (resource.Type === type) found.push({ stack, logicalId, resource });
    }
  }
  return found;
}

/** The ClusterSettings entry CloudFormation reads, or undefined if the setting was omitted. */
function containerInsightsSetting(resource: CfnResource): string | undefined {
  const settings = (resource.Properties?.ClusterSettings ?? []) as Array<{ Name?: string; Value?: string }>;
  return settings.find((setting) => setting.Name === "containerInsights")?.Value;
}

describe("optional controls: ECS Container Insights", () => {
  it("is OFF in the approved default, in config and in the synthesized cluster", () => {
    // Both halves matter. The template check alone would pass if the toggle were
    // on but the code path broken; the config check alone would pass if the code
    // path ignored the toggle.
    for (const envName of ["prod", "staging"] as const) {
      assert.equal(fixtureEnvironment(envName).pendingApproval.containerInsights, false);
    }

    const clusters = resourcesOfType("AWS::ECS::Cluster");
    assert.equal(clusters.length, 2, "expected one cluster per environment");
    for (const { stack, resource } of clusters) {
      // "disabled" WRITTEN OUT, not merely absent. An omitted setting inherits
      // the account-level default, and this account runs an unrelated workload
      // that could switch that default on — the first anyone would know of it is
      // the per-metric CloudWatch bill on a pre-revenue service.
      assert.equal(containerInsightsSetting(resource), "disabled", `${stack} does not pin the setting off`);
    }
  });

  it("turning it on enables the setting on this environment's cluster", () => {
    const clusters = resourcesIn(insightsOn, "AWS::ECS::Cluster");
    assert.equal(clusters.length, 1, "expected exactly one cluster in the prod variant");
    const cluster = clusters[0];
    assert.ok(cluster, "expected the prod cluster");
    assert.equal(cluster.resource.Properties?.ClusterName, clusterName("prod"));
    assert.equal(containerInsightsSetting(cluster.resource), "enabled");
  });

  it("turning it on creates no resource, in any stack", () => {
    // Container Insights is a cluster SETTING, not infrastructure. If enabling it
    // ever starts emitting resources — a log group, a metric filter, a dashboard —
    // that is a cost and a retention decision that must surface in review rather
    // than arrive with a one-line config diff.
    const before = resourceTypeCounts(defaultProdTemplates());
    const after = resourceTypeCounts([...templatesOf(insightsOn).values()]);
    assert.deepEqual(after, before, "the toggle added or removed a resource");
  });
});

describe("optional controls: the toggles the reused network left behind", () => {
  /*
   * flowLogs, albAccessLogs and dnsFirewall survive in config so Phase 5 can
   * rewire them to whatever it builds. Today nothing reads them. That is a fact
   * worth PINNING rather than commenting: a reviewer reading environments.ts
   * sees four toggles that look equally live, and the cost of believing one is
   * live is switching on a control that never engages.
   */
  it("flow logs, ALB access logs and the DNS firewall render nothing when switched on", () => {
    for (const type of [
      "AWS::EC2::FlowLog",
      "AWS::S3::Bucket",
      "AWS::S3::BucketPolicy",
      "AWS::Route53Resolver::FirewallDomainList",
      "AWS::Route53Resolver::FirewallRuleGroup",
      "AWS::Route53Resolver::FirewallRuleGroupAssociation",
    ]) {
      assert.deepEqual(resourcesIn(strandedOn, type), [], `${type} appeared — the toggle has an implementation again`);
      assert.deepEqual(resourcesOfType(type), [], `${type} must not exist in the approved default either`);
    }
  });

  it("switching all three on changes not one byte of the synthesized templates", () => {
    // The strongest available statement that they are inert, and the one that
    // fails the day somebody wires one back up: whoever does that must come here
    // and replace this test with a real assertion about the resource they added.
    assert.deepEqual([...templatesOf(strandedOn).values()], defaultProdTemplates());
  });
});

/** The four prod templates from the shared fixture assembly, in stack order. */
function defaultProdTemplates(): CfnTemplate[] {
  return STACK_COMPONENTS.map((component) => rawTemplate("prod", component));
}

/** How many of each CloudFormation type a set of templates declares, summed across stacks. */
function resourceTypeCounts(templates: readonly CfnTemplate[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const template of templates) {
    for (const resource of Object.values(template.Resources ?? {})) {
      counts[resource.Type] = (counts[resource.Type] ?? 0) + 1;
    }
  }
  return counts;
}
