/*
 * Governance invariants: tagging, explicit targeting, offline determinism, and
 * the two properties a SHARED account makes load-bearing.
 *
 * The tagging test is not bookkeeping pedantry. This AWS account already carries
 * an unrelated workload on the same bill, and without a Project tag the only way
 * to attribute spend is to recognise resource names by eye.
 *
 * The name-collision test is specific to the single-account decision: with the
 * environment no longer expressed as an account boundary, two environments share
 * one namespace, and the first unqualified physical name is the one that makes
 * `cdk deploy staging` fail — or worse, succeed by taking over a production
 * resource. Phase 4C made this test carry MORE weight, not less: the two
 * environments now also share one VPC, so the physical name is the ONLY thing
 * keeping prod and staging apart.
 *
 * The "no context lookups" test protects a property that is easy to lose by
 * accident, and Phase 4C put it directly in the line of fire: the app now
 * imports an existing VPC, and the obvious way to write that — `Vpc.fromLookup`
 * — makes synth require live AWS credentials, write a machine-specific
 * cdk.context.json, and stop being reproducible in CI. The stack uses
 * `fromVpcAttributes` with injected ids instead; this test is what notices if
 * that is ever "simplified".
 *
 * The scope test is the third leg. Phase 4C reuses a network and stops short of
 * compute, so the list of things this app must NOT create is longer than it was,
 * and every entry on it is a decision someone made rather than an omission.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  ALL_ENV_NAMES,
  DEFAULT_ENV_NAMES,
  UNRESOLVED_ACCOUNT_ID,
  resolvePlatformInputs,
} from "../config/environments";
import { HOME_REGION } from "../config/guardrails";
import { MANDATORY_TAG_KEYS } from "../config/tags";
import { stackName } from "../config/naming";
import {
  STACK_COMPONENTS,
  allResourcesForEnv,
  allTemplates,
  assembly,
  environmentOf,
  stackNames,
  type CfnResource,
} from "./synth";

interface TagPair {
  readonly Key?: string;
  readonly Value?: unknown;
}

/**
 * Where each resource type keeps the name that must be unique inside one AWS
 * account. Deliberately a per-type map rather than a list of property names: a
 * blanket property list would read `Family` off an RDS parameter group and treat
 * an ENGINE VERSION as a physical name, which is both wrong and the kind of
 * wrong that makes the collision test pass for the wrong reason.
 *
 * Only types this app can actually create are listed. Nothing here is
 * speculative: an entry for a type nothing creates is a test that silently
 * checks nothing.
 */
const PHYSICAL_NAME_PROPERTY: Readonly<Record<string, string>> = {
  "AWS::EC2::SecurityGroup": "GroupName",
  "AWS::ECR::Repository": "RepositoryName",
  "AWS::ECS::Cluster": "ClusterName",
  "AWS::IAM::Role": "RoleName",
  "AWS::KMS::Alias": "AliasName",
  "AWS::Logs::LogGroup": "LogGroupName",
  "AWS::RDS::DBInstance": "DBInstanceIdentifier",
  "AWS::SecretsManager::Secret": "Name",
};

interface PhysicalName {
  readonly type: string;
  readonly value: string;
}

function physicalNamesIn(resources: CfnResource[]): PhysicalName[] {
  const names: PhysicalName[] = [];
  for (const resource of resources) {
    const property = PHYSICAL_NAME_PROPERTY[resource.Type];
    if (!property) continue;
    const value = resource.Properties?.[property];
    if (typeof value === "string") names.push({ type: resource.Type, value });
  }
  return names;
}

function keyOf(name: PhysicalName): string {
  return `${name.type} ${name.value}`;
}

/** Every logical id of `type` across the whole app, labelled for a legible failure. */
function createdOfType(type: string): string[] {
  return allTemplates().flatMap(([name, template]) =>
    Object.keys(template.findResources(type)).map((logicalId) => `${name}/${logicalId} (${type})`),
  );
}

describe("governance", () => {
  it("every taggable resource carries the full mandatory tag set", () => {
    const offenders: string[] = [];
    let tagged = 0;

    for (const [name, template] of allTemplates()) {
      const json = template.toJSON() as { Resources?: Record<string, { Properties?: { Tags?: unknown } }> };
      for (const [logicalId, resource] of Object.entries(json.Resources ?? {})) {
        const tags = resource.Properties?.Tags;
        // Only resources that actually support the array tag form are in scope;
        // IAM policies and security-group rules have nowhere to put a tag.
        if (!Array.isArray(tags)) continue;
        tagged += 1;
        const keys = new Set((tags as TagPair[]).map((tag) => tag.Key));
        const missing = MANDATORY_TAG_KEYS.filter((key) => !keys.has(key));
        if (missing.length > 0) offenders.push(`${name}/${logicalId} missing ${missing.join(", ")}`);
      }
    }

    assert.ok(tagged > 0, "no taggable resource was found — the test would pass vacuously");
    assert.deepEqual(offenders, []);
  });

  it("the Project tag separates Xaviour from the other workload in this account", () => {
    for (const [name, template] of allTemplates()) {
      const json = template.toJSON() as { Resources?: Record<string, { Properties?: { Tags?: TagPair[] } }> };
      for (const [logicalId, resource] of Object.entries(json.Resources ?? {})) {
        const tags = resource.Properties?.Tags;
        if (!Array.isArray(tags)) continue;
        const project = tags.find((tag) => tag.Key === "Project")?.Value;
        assert.equal(project, "Xaviour", `${name}/${logicalId} must be attributable to Xaviour`);
        assert.equal(tags.find((tag) => tag.Key === "ManagedBy")?.Value, "CDK");
      }
    }
  });

  it("synthesis needs no AWS lookups", () => {
    // A non-empty `missing` list is CDK telling you it must call AWS to finish.
    // The reused-VPC design is the standing temptation here: `Vpc.fromLookup`
    // would land in this list, and every injected id exists to avoid it.
    assert.deepEqual(assembly.manifest.missing ?? [], []);
  });

  it("every stack names ONE concrete account and the home region", () => {
    assert.equal(stackNames.length, ALL_ENV_NAMES.length * STACK_COMPONENTS.length);
    const accounts = new Set<string>();
    for (const name of stackNames) {
      const { account, region } = environmentOf(name);
      assert.equal(region, HOME_REGION, `${name} must be pinned to ${HOME_REGION}`);
      // The impossible id here because the tests run without credentials; the
      // point of the assertion is that the account is a concrete value, not a token.
      assert.equal(account, UNRESOLVED_ACCOUNT_ID, `${name} must name a concrete account`);
      assert.ok(!account.includes("Token"), `${name} is environment-agnostic`);
      accounts.add(account);
    }
    // The single-account decision, asserted rather than assumed: prod and staging
    // must resolve to the SAME account, or the account-per-environment shape has
    // crept back in.
    assert.equal(accounts.size, 1, "every environment must target the same AWS account");
  });

  it("each environment gets its own four stacks", () => {
    for (const envName of ALL_ENV_NAMES) {
      for (const component of STACK_COMPONENTS) {
        assert.ok(stackNames.includes(stackName(envName, component)), `missing ${stackName(envName, component)}`);
      }
    }
  });

  it("no physical resource name is shared between environments", () => {
    // The single-account decision's sharpest edge, and sharper still since the
    // environments were moved onto ONE shared VPC: there is no address range,
    // no account and no network boundary between prod and staging any more.
    // These names are the whole separation.
    const perEnvironment = ALL_ENV_NAMES.map((envName) =>
      physicalNamesIn(allResourcesForEnv(envName)).map(keyOf),
    );
    const [first, second] = perEnvironment;
    assert.ok(first && second && first.length > 0, "expected physical names in both environments");

    const collisions = first.filter((name) => second.includes(name));
    assert.deepEqual(collisions, [], "these names would collide in the shared account");
  });

  it("physical names are prefixed so the shared account stays filterable", () => {
    const carriesPrefix = ({ value }: { value: string }): boolean =>
      value.startsWith("xaviour") ||
      value.startsWith("/xaviour") ||
      value.startsWith("alias/xaviour") ||
      // RDS chooses this log-group path itself; the instance id inside it is ours.
      value.startsWith("/aws/rds/instance/xaviour");

    const offenders = physicalNamesIn(allResourcesForEnv("prod")).filter((name) => !carriesPrefix(name)).map(keyOf);
    assert.deepEqual(offenders, [], "every Xaviour physical name must carry the project prefix");
  });

  it("a bare `cdk synth` produces the V1 target only", () => {
    // Staging is a shape we agreed on, not infrastructure anyone agreed to pay
    // for. It must not appear unless it is asked for by name.
    const inputs = resolvePlatformInputs(undefined);
    assert.deepEqual([...inputs.envNames], [...DEFAULT_ENV_NAMES]);
  });

  it("nothing outside the approved V1 scope is created", () => {
    // The design named exactly what V1 contains. Anything on this list arriving
    // later should be a decision, not a diff nobody noticed.
    const outOfScope = [
      "AWS::SQS::Queue",
      "AWS::Events::Rule",
      "AWS::SNS::Topic",
      "AWS::ElastiCache::CacheCluster",
      "AWS::ElastiCache::ReplicationGroup",
      "AWS::OpenSearchService::Domain",
      "AWS::CloudFront::Distribution",
      "AWS::EKS::Cluster",
      "AWS::NetworkFirewall::Firewall",
      "AWS::S3::Bucket",
      // A Lambda here would mean a CDK custom resource crept in — an
      // un-reviewed function with permissions nobody chose.
      "AWS::Lambda::Function",
      // A second hosted zone splits DNS authority for xaviour.ai, and a second
      // certificate is a second thing to renew — both already exist in the
      // account and are IMPORTED. (Restored from the deleted compute-exposure
      // suite; the ban outlives the stack that first carried it.)
      "AWS::Route53::HostedZone",
      "AWS::CertificateManager::Certificate",
    ];
    const created = outOfScope.flatMap(createdOfType);
    assert.deepEqual(created, [], "an out-of-scope service was created");
  });

  it("the app builds no network of its own — every part of it is imported", () => {
    /*
     * Phase 4C reversed the dedicated-VPC design on live eu-west-1 pricing: a
     * private VPC needs a NAT gateway ($35.04/mo) or interface endpoints
     * ($8.03/mo each per AZ) before a Fargate task can reach anything, and
     * PrivateLink cannot carry the Google API traffic the product exists for.
     * So the account's existing VPC is REUSED and this app owns only security
     * groups.
     *
     * Every type below is therefore a cost AND a correctness regression if it
     * reappears: a second VPC that nothing routes to, or a route added to the
     * route table the live landing page depends on. The S3 gateway endpoint is
     * on the list for that second reason — it is free, and it was still
     * rejected, because it would add a prefix-list route to a shared table.
     */
    const networkTypes = [
      "AWS::EC2::VPC",
      "AWS::EC2::Subnet",
      "AWS::EC2::RouteTable",
      "AWS::EC2::Route",
      "AWS::EC2::SubnetRouteTableAssociation",
      "AWS::EC2::NatGateway",
      "AWS::EC2::EIP",
      "AWS::EC2::InternetGateway",
      "AWS::EC2::VPCGatewayAttachment",
      "AWS::EC2::VPCEndpoint",
    ];
    const created = networkTypes.flatMap(createdOfType);
    assert.deepEqual(created, [], "this app reuses the existing VPC; it must create no network infrastructure");

    // Not vacuous: the stack that creates none of the above must still create
    // the three security groups that ARE the boundary (app, migration, db).
    assert.equal(
      createdOfType("AWS::EC2::SecurityGroup").length,
      3 * ALL_ENV_NAMES.length,
      "expected exactly three Xaviour security groups per environment",
    );
  });

  it("the Phase 5 compute is exactly the approved frugal shape — and nothing beyond it", () => {
    /*
     * The old Phase 4C ban on compute types is retired (the artifact exists);
     * what replaces it is the approved shape: one service and two task
     * definitions per environment, one target group and one listener rule on
     * the EXISTING ALB, one alias record — and still NO load balancer or
     * listener of our own, and no autoscaling until evidence asks for it.
     */
    const per = ALL_ENV_NAMES.length;
    assert.equal(createdOfType("AWS::ECS::Service").length, per, "one service per environment");
    assert.equal(createdOfType("AWS::ECS::TaskDefinition").length, 2 * per, "app + migration task definitions");
    assert.equal(createdOfType("AWS::ElasticLoadBalancingV2::TargetGroup").length, per);
    assert.equal(createdOfType("AWS::ElasticLoadBalancingV2::ListenerRule").length, per);
    assert.equal(createdOfType("AWS::Route53::RecordSet").length, per, "the app.<zone> alias only");
    // Still imported, never created: a second ALB or listener would split the
    // edge, and autoscaling is a decision, not a default.
    for (const banned of [
      "AWS::ElasticLoadBalancingV2::LoadBalancer",
      "AWS::ElasticLoadBalancingV2::Listener",
      "AWS::ApplicationAutoScaling::ScalableTarget",
      "AWS::ApplicationAutoScaling::ScalingPolicy",
    ]) {
      assert.deepEqual(createdOfType(banned), [], `${banned} must not be created`);
    }

    assert.equal(createdOfType("AWS::ECS::Cluster").length, per);
    assert.equal(createdOfType("AWS::ECR::Repository").length, per);
  });
});
