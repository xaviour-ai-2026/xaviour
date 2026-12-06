/*
 * Network isolation invariants.
 *
 * Phase 4C reversed the dedicated-VPC design: the platform now CREATES no
 * network at all. It imports the account's existing VPC, its public subnets, its
 * two local-route-only subnets and the existing load balancer's security group,
 * and adds exactly three security groups of its own — application, migration,
 * database. The reasoning (a dedicated VPC has no egress without a $35.04/mo NAT
 * gateway, and PrivateLink cannot carry the Google API traffic the product
 * exists for) lives in lib/network-stack.ts.
 *
 * That reversal moves where the boundary is, so it moves what these tests can
 * honestly assert. Route tables, subnet tiers and NAT gateways are no longer
 * this app's to prove — they are someone else's resources, absent from the
 * template. What IS this app's, entirely, is the security groups. They are now
 * the whole boundary, which makes these assertions more load-bearing than they
 * were, not less.
 *
 * The one that matters most: the future application task will carry a public
 * IPv4 address. Under the old private design a security-group mistake left a
 * task unreachable anyway; here a single CIDR ingress rule would make it
 * genuinely internet-facing. So "the application group has no CIDR ingress rule
 * of any kind" is not a stylistic preference — it is the control.
 *
 * Everything is checked against the synthesized template rather than the
 * constructs, and the platform-wide checks scan EVERY stack, so a rule added
 * later in the wrong place still fails here.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { ALL_ENV_NAMES, FIXTURE_NETWORK, loadEnvironment } from "../config/environments";
import { resourceName } from "../config/naming";
import { everyIngressRule, securityGroupIdsByName } from "./cfn";
import { TEST_INPUTS, resourcesOfType } from "./synth";

const POSTGRES_PORT = 5432;
const ANY_IPV4 = "0.0.0.0/0";
const ANY_IPV6 = "::/0";
/** CDK's placeholder for "this group has no egress rules"; CloudFormation cannot express an empty list. */
const DENY_ALL_PLACEHOLDER = "255.255.255.255/32";

/**
 * Network resources this app deliberately no longer emits. Each one is either
 * imported from the shared VPC or was priced out in Phase 4C, and every one of
 * them would be a change to infrastructure the LIVE landing page also uses.
 */
const NETWORK_RESOURCE_TYPES = [
  "AWS::EC2::VPC",
  "AWS::EC2::VPCCidrBlock",
  "AWS::EC2::Subnet",
  "AWS::EC2::RouteTable",
  "AWS::EC2::Route",
  "AWS::EC2::SubnetRouteTableAssociation",
  "AWS::EC2::NatGateway",
  "AWS::EC2::InternetGateway",
  "AWS::EC2::VPCGatewayAttachment",
  "AWS::EC2::EIP",
  "AWS::EC2::VPCEndpoint",
] as const;

interface RuleProperties {
  readonly CidrIp?: string;
  readonly CidrIpv6?: string;
  readonly SourcePrefixListId?: unknown;
  readonly SourceSecurityGroupId?: unknown;
  readonly FromPort?: number;
  readonly ToPort?: number;
  readonly IpProtocol?: string;
}

/**
 * Every ingress rule in the WHOLE app, from both places CloudFormation can
 * express one. The per-environment helper in cfn.ts reads only the network
 * stack; this one exists so a rule smuggled into another stack cannot slip past
 * the platform-wide checks below.
 */
function everyIngressRuleAnywhere(): Array<{ where: string; rule: RuleProperties }> {
  const found: Array<{ where: string; rule: RuleProperties }> = [];
  for (const { stack, logicalId, resource } of resourcesOfType("AWS::EC2::SecurityGroup")) {
    const inline = (resource.Properties?.SecurityGroupIngress ?? []) as RuleProperties[];
    for (const rule of inline) found.push({ where: `${stack}/${logicalId} (inline)`, rule });
  }
  for (const { stack, logicalId, resource } of resourcesOfType("AWS::EC2::SecurityGroupIngress")) {
    found.push({ where: `${stack}/${logicalId}`, rule: (resource.Properties ?? {}) as RuleProperties });
  }
  return found;
}

interface EgressRule {
  readonly where: string;
  readonly rule: RuleProperties;
}

/** Every egress rule in the whole app, inline and standalone, with where it came from. */
function everyEgressRuleAnywhere(): EgressRule[] {
  const found: EgressRule[] = [];
  for (const { stack, logicalId, resource } of resourcesOfType("AWS::EC2::SecurityGroup")) {
    const inline = (resource.Properties?.SecurityGroupEgress ?? []) as RuleProperties[];
    for (const rule of inline) found.push({ where: `${stack}/${logicalId} (inline)`, rule });
  }
  for (const { stack, logicalId, resource } of resourcesOfType("AWS::EC2::SecurityGroupEgress")) {
    found.push({ where: `${stack}/${logicalId}`, rule: (resource.Properties ?? {}) as RuleProperties });
  }
  return found;
}

/** A rule is "from a CIDR" if it names any address range rather than a peer group. */
function isCidrSourced(rule: RuleProperties): boolean {
  return rule.CidrIp !== undefined || rule.CidrIpv6 !== undefined || rule.SourcePrefixListId !== undefined;
}

/** The three groups this app owns, by physical name, for one environment. */
function groupNames(envName: (typeof ALL_ENV_NAMES)[number]): Record<"app" | "migration" | "db", string> {
  return {
    app: resourceName(envName, "app"),
    migration: resourceName(envName, "db", "migration"),
    db: resourceName(envName, "db"),
  };
}

describe("network isolation", () => {
  it("the platform creates no network of its own — the VPC, subnets and routing are reused", () => {
    // Not a tidiness check. Emitting any of these would mean either a dedicated
    // VPC (which has no egress without a NAT gateway) or an edit to the route
    // tables and gateways the live landing page runs on.
    const created: string[] = [];
    for (const type of NETWORK_RESOURCE_TYPES) {
      for (const { stack, logicalId } of resourcesOfType(type)) created.push(`${stack}/${logicalId} (${type})`);
    }
    assert.deepEqual(created, [], "this app must import the existing network, never create one");
  });

  it("every security group is created inside the reused VPC, by injected id", () => {
    // A group in the wrong VPC silently permits nothing and is impossible to see
    // in a template review, so the id is pinned to the injected one.
    const groups = resourcesOfType("AWS::EC2::SecurityGroup");
    assert.equal(groups.length, ALL_ENV_NAMES.length * 3, "expected three security groups per environment");
    for (const { stack, logicalId, resource } of groups) {
      assert.equal(
        resource.Properties?.VpcId,
        FIXTURE_NETWORK.vpcId,
        `${stack}/${logicalId} is not attached to the reused VPC`,
      );
    }
  });

  it("the load balancer's security group is imported, never created here", () => {
    // The ALB group belongs to the live landing page. It is imported with
    // mutable:false precisely so no addIngressRule anywhere in this app can edit
    // it; the proof of that here is that no such group appears in any template.
    // Matched on the physical name and on "load balancer" rather than on "ALB",
    // because the application group's description legitimately names the ALB as
    // its peer.
    const albNames = new Set(ALL_ENV_NAMES.map((envName) => resourceName(envName, "alb")));
    const offenders = resourcesOfType("AWS::EC2::SecurityGroup").filter(({ resource }) => {
      const name = String(resource.Properties?.GroupName ?? "");
      const description = String(resource.Properties?.GroupDescription ?? "");
      return albNames.has(name) || /load balancer/i.test(description);
    });
    assert.deepEqual(
      offenders.map(({ stack, logicalId }) => `${stack}/${logicalId}`),
      [],
      "a load-balancer security group is being created; it must be imported",
    );
  });

  it("no ingress rule anywhere in the platform is sourced from a CIDR", () => {
    // Subsumes the older "nothing exposes 5432 to the internet" check: every
    // group this app owns takes traffic from a peer group or from nobody, so a
    // "temporary" office-IP range fails here too. The load balancer — the one
    // thing that legitimately faces the internet — is reused, not created.
    const offenders = everyIngressRuleAnywhere().filter(({ rule }) => isCidrSourced(rule));
    assert.deepEqual(
      offenders.map(({ where }) => where),
      [],
      "a security group accepts traffic from an address range",
    );
  });

  it("no security group allows unrestricted outbound traffic", () => {
    // An open egress rule on a task is what turns a code-execution bug into an
    // exfiltration channel on whatever port the attacker prefers.
    const offenders = everyEgressRuleAnywhere().filter(
      ({ rule }) => (rule.CidrIp === ANY_IPV4 || rule.CidrIpv6 === ANY_IPV6) && rule.IpProtocol === "-1",
    );
    assert.deepEqual(
      offenders.map(({ where }) => where),
      [],
      "a security group allows all protocols to anywhere",
    );
  });

  it("the only egress to the whole internet is HTTPS", () => {
    // Tasks now egress through the shared VPC's internet gateway rather than a
    // NAT gateway, so what the 0.0.0.0/0 rules allow is the entire outbound
    // story. DNS and time sync are scoped to the VPC CIDR and to the link-local
    // address; anything else opening a wildcard port would be new and is worth
    // failing on. Stated honestly: 443-anywhere is still a wide channel — the
    // Phase 3 typed-action boundary is what constrains what the app DOES.
    const offenders = everyEgressRuleAnywhere().filter(({ rule }) => {
      if (rule.CidrIp !== ANY_IPV4 && rule.CidrIpv6 !== ANY_IPV6) return false;
      return !(rule.IpProtocol === "tcp" && rule.FromPort === 443 && rule.ToPort === 443);
    });
    assert.deepEqual(
      offenders.map(({ where }) => where),
      [],
      "a security group opens a non-HTTPS channel to the whole internet",
    );
  });

  it("the database can originate no traffic at all", () => {
    // A database has no reason to make outbound connections. Closing egress turns
    // a compromised instance into a dead end rather than a pivot point.
    const dbGroups = resourcesOfType("AWS::EC2::SecurityGroup").filter(({ resource }) =>
      String(resource.Properties?.GroupDescription ?? "").includes("RDS PostgreSQL"),
    );
    assert.equal(dbGroups.length, ALL_ENV_NAMES.length, "expected one database security group per environment");
    for (const { stack, logicalId, resource } of dbGroups) {
      const egress = (resource.Properties?.SecurityGroupEgress ?? []) as RuleProperties[];
      const realRules = egress.filter((rule) => rule.CidrIp !== DENY_ALL_PLACEHOLDER);
      assert.deepEqual(realRules, [], `${stack}/${logicalId} must not originate traffic`);
    }

    // Standalone egress resources are the other half: a group-to-group rule is
    // emitted as its own resource and would not appear in the inline list above.
    const dbGroupIds = new Set(dbGroups.map(({ logicalId }) => logicalId));
    const standalone = resourcesOfType("AWS::EC2::SecurityGroupEgress").filter(({ resource }) => {
      const owner = (resource.Properties?.GroupId ?? {}) as { "Fn::GetAtt"?: unknown[]; Ref?: string };
      const id = owner.Ref ?? (Array.isArray(owner["Fn::GetAtt"]) ? owner["Fn::GetAtt"][0] : undefined);
      return typeof id === "string" && dbGroupIds.has(id);
    });
    assert.deepEqual(
      standalone.map(({ logicalId }) => logicalId),
      [],
      "the database group has an outbound rule to another security group",
    );
  });

  for (const envName of ALL_ENV_NAMES) {
    const names = groupNames(envName);

    it(`${envName}: the network stack adds exactly three groups — application, migration and database`, () => {
      const byName = securityGroupIdsByName(envName);
      assert.deepEqual([...byName.keys()].sort(), [names.app, names.db, names.migration].sort());
    });

    it(`${envName}: the application group takes one ingress rule, from the imported ALB group`, () => {
      const byName = securityGroupIdsByName(envName);
      const appGroupId = byName.get(names.app);
      assert.ok(appGroupId, "expected the application security group");

      const rules = everyIngressRule(envName).filter((rule) => rule.targetGroup === appGroupId);
      assert.equal(rules.length, 1, "the application group must accept exactly one source");

      const rule = rules[0]?.properties as RuleProperties;
      // A literal sg- id, not a Ref: the peer is the EXISTING load balancer's
      // group, imported by the id injected at synth time. A Ref here would mean
      // this app had created a load balancer group of its own.
      assert.equal(
        rule.SourceSecurityGroupId,
        FIXTURE_NETWORK.albSecurityGroupId,
        "application ingress must come from the imported ALB group",
      );
      const containerPort = loadEnvironment(envName, TEST_INPUTS).service.containerPort;
      assert.equal(rule.IpProtocol, "tcp");
      assert.equal(rule.FromPort, containerPort, "ingress must open the container port and nothing wider");
      assert.equal(rule.ToPort, containerPort);
    });

    it(`${envName}: the application group has no CIDR ingress rule of any kind`, () => {
      // THE assertion this design stands on. The Fargate task will hold a public
      // IPv4 address, so a CIDR rule here — even 443 from "the office" — is the
      // single edit that would make it genuinely reachable from the internet.
      // Peer-group ingress cannot do that; an address range can.
      const byName = securityGroupIdsByName(envName);
      const appGroupId = byName.get(names.app);
      assert.ok(appGroupId, "expected the application security group");

      const offenders = everyIngressRule(envName)
        .filter((rule) => rule.targetGroup === appGroupId)
        .filter((rule) => isCidrSourced(rule.properties as RuleProperties));
      assert.deepEqual(
        offenders.map((rule) => rule.source),
        [],
        "the internet-addressable task group accepts an address range",
      );
    });

    it(`${envName}: the migration group accepts no ingress at all`, () => {
      // A one-off migration task is reached by nobody. It is a separate group
      // from the application on purpose, so its access to the database can be
      // revoked without touching the request-serving path.
      const byName = securityGroupIdsByName(envName);
      const migrationGroupId = byName.get(names.migration);
      assert.ok(migrationGroupId, "expected the migration security group");

      const rules = everyIngressRule(envName).filter((rule) => rule.targetGroup === migrationGroupId);
      assert.deepEqual(
        rules.map((rule) => rule.source),
        [],
        "the migration group must be reachable from nothing",
      );
    });

    it(`${envName}: the database accepts 5432 from the app and migration groups and from nothing else`, () => {
      const byName = securityGroupIdsByName(envName);
      const dbGroupId = byName.get(names.db);
      const appGroupId = byName.get(names.app);
      const migrationGroupId = byName.get(names.migration);
      assert.ok(dbGroupId && appGroupId && migrationGroupId, "expected the db, app and migration groups");

      const rules = everyIngressRule(envName).filter((rule) => rule.targetGroup === dbGroupId);
      assert.equal(rules.length, 2, "the database must accept exactly two sources");

      const peers = new Set<string>();
      for (const { source, properties } of rules) {
        const rule = properties as RuleProperties;
        assert.equal(rule.IpProtocol, "tcp", `${source} must be TCP`);
        assert.equal(rule.FromPort, POSTGRES_PORT, `${source} must open only PostgreSQL`);
        assert.equal(rule.ToPort, POSTGRES_PORT, `${source} must open only PostgreSQL`);

        const peer = (rule.SourceSecurityGroupId ?? {}) as { "Fn::GetAtt"?: unknown[] };
        const peerId = Array.isArray(peer["Fn::GetAtt"]) ? peer["Fn::GetAtt"][0] : undefined;
        assert.ok(typeof peerId === "string", `${source} must name a peer security group`);
        peers.add(peerId);
      }
      assert.deepEqual([...peers].sort(), [appGroupId, migrationGroupId].sort());
    });
  }
});
