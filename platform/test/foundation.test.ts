/*
 * The compute FOUNDATION: the container repository, the cluster and the log group.
 *
 * WHY THIS FILE EXISTS. The repository's hardening — immutable tags, scan on
 * push, the lifecycle rules, RETAIN — used to be asserted in
 * compute-exposure.test.ts, which Phase 4C deleted along with the compute stack.
 * That left the repository with no test at all. These are the properties that
 * matter before the first image is ever pushed, so they are pinned now rather
 * than when Phase 5 adds the service.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { ALL_ENV_NAMES } from "../config/environments";
import { clusterName, ecrRepositoryName, logGroupName } from "../config/naming";
import { allResources } from "./synth";
import type { EnvName } from "../config/environments";
import type { CfnResource } from "./synth";

/** Resources of one type inside one stack, in the shape these assertions read. */
function inStack(envName: EnvName, component: "Foundation", type: string): Array<{ resource: CfnResource }> {
  return Object.values(allResources(envName, component))
    .filter((r) => r.Type === type)
    .map((resource) => ({ resource }));
}

describe("foundation: the container repository", () => {
  for (const envName of ALL_ENV_NAMES) {
    it(`${envName}: exactly one repository, Xaviour-owned and never the landing page's`, () => {
      const repos = inStack(envName, "Foundation", "AWS::ECR::Repository");
      assert.equal(repos.length, 1, "one repository per environment");
      const name = String(repos[0]?.resource.Properties?.RepositoryName);
      assert.equal(name, ecrRepositoryName(envName));
      // The reason this is not `xaviour-web`: that repository carries a keep-25
      // lifecycle rule, and a shared repository is a shared expiry policy — enough
      // landing-page releases would expire the digest this service is pinned to.
      assert.notEqual(name, "xaviour-web", "must not share the landing page's repository");
    });

    it(`${envName}: tags are immutable, so a pushed digest cannot be swapped underneath a running task`, () => {
      const repo = inStack(envName, "Foundation", "AWS::ECR::Repository")[0];
      assert.equal(repo?.resource.Properties?.ImageTagMutability, "IMMUTABLE");
    });

    it(`${envName}: images are scanned on push, and the repository survives a stack delete`, () => {
      const repo = inStack(envName, "Foundation", "AWS::ECR::Repository")[0];
      const scan = repo?.resource.Properties?.ImageScanningConfiguration as { ScanOnPush?: boolean } | undefined;
      assert.equal(scan?.ScanOnPush, true, "scan on push must be on");
      // Image history is evidence. A stack delete must never take it.
      assert.equal(repo?.resource.DeletionPolicy, "Retain");
    });

    it(`${envName}: a lifecycle policy bounds storage without expiring the rollback window`, () => {
      const repo = inStack(envName, "Foundation", "AWS::ECR::Repository")[0];
      const lifecycle = repo?.resource.Properties?.LifecyclePolicy as { LifecyclePolicyText?: string } | undefined;
      const rules = (JSON.parse(String(lifecycle?.LifecyclePolicyText ?? "{}")) as { rules?: Array<Record<string, unknown>> }).rules ?? [];
      assert.ok(rules.length >= 2, "expected an untagged rule and a keep-N rule");
      const keepN = rules.find((r) => {
        const sel = r.selection as { countType?: string; countNumber?: number } | undefined;
        return sel?.countType === "imageCountMoreThan";
      });
      const kept = (keepN?.selection as { countNumber?: number } | undefined)?.countNumber ?? 0;
      assert.ok(kept >= 10, `the rollback window must be more than a couple of releases, got ${kept}`);
    });
  }
});

describe("foundation: the cluster and the log group", () => {
  for (const envName of ALL_ENV_NAMES) {
    it(`${envName}: the cluster name matches the one the task-role trust policies pin`, () => {
      const clusters = inStack(envName, "Foundation", "AWS::ECS::Cluster");
      assert.equal(clusters.length, 1);
      // Load-bearing: the app and migration roles trust ECS only for tasks whose
      // aws:SourceArn is inside THIS cluster. If the two spellings drift, the
      // trust condition silently matches nothing and every task fails to start.
      assert.equal(String(clusters[0]?.resource.Properties?.ClusterName), clusterName(envName));
    });

    it(`${envName}: the application log group is declared with retention and a customer-managed key`, () => {
      const groups = inStack(envName, "Foundation", "AWS::Logs::LogGroup");
      assert.equal(groups.length, 1);
      const props = groups[0]?.resource.Properties ?? {};
      assert.equal(String(props.LogGroupName), logGroupName(envName, "app"));
      // Declared rather than left to ECS: ECS would create it on first write with
      // no retention and the AWS-owned key, and neither can be set afterwards in IaC.
      assert.ok(Number(props.RetentionInDays) > 0, "retention must be bounded");
      assert.ok(props.KmsKeyId, "application logs carry user-adjacent metadata — CMK, not the AWS-owned key");
      assert.equal(groups[0]?.resource.DeletionPolicy, "Retain");
    });

    it(`${envName}: the foundation runs nothing — no service, no task definition`, () => {
      // Phase 4C stops at the foundation because apps/web has no container image.
      // A service pinned to zero tasks would be scaffolding that looks like infrastructure.
      for (const type of ["AWS::ECS::Service", "AWS::ECS::TaskDefinition", "AWS::ElasticLoadBalancingV2::TargetGroup"]) {
        assert.deepEqual(inStack(envName, "Foundation", type), [], `${type} belongs to Phase 5`);
      }
    });
  }
});
