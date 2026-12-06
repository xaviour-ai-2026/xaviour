/*
 * NetworkStack — the traffic rules. It creates no network.
 *
 * THE DECISION THIS FILE ENCODES, and why it reversed.
 *
 * The earlier design built a dedicated VPC with public / private-app /
 * private-data tiers and one NAT gateway. Phase 4C priced that against the live
 * estate and reversed it. Three facts decided it:
 *
 *   1. A dedicated VPC gives Fargate no egress on its own. Egress costs either a
 *      NAT gateway ($0.048/hr = $35.04/mo, queried from the AWS Pricing API) or
 *      interface endpoints ($0.011/hr per endpoint per AZ = $8.03/mo each).
 *   2. Interface endpoints cannot replace NAT here at any price. The product's
 *      entire purpose is calling Gmail, Calendar and Google OAuth. PrivateLink
 *      carries no internet path, so it would be NAT *plus* $80/mo of endpoints.
 *   3. The account's existing VPC already has the shape the design wanted. Two
 *      subnets sit on a route table holding ONLY the local route — no NAT, no
 *      internet gateway. That is a true isolated data tier, already built.
 *
 * So Xaviour reuses the VPC and the load balancer, and pays $3.65/mo for one
 * public IPv4 address instead of $35.04/mo for a NAT gateway. The security
 * difference is one thing: the task will hold a routable address. It is not
 * reachable — security groups are default-deny inbound and the task group below
 * accepts traffic from the ALB's group and from no CIDR at all.
 *
 * STATED HONESTLY, because it is the real cost of this choice: under a private
 * design a security-group mistake leaves a task unreachable anyway; here it
 * would be immediately internet-facing. That is why the group is written with no
 * CIDR ingress rule of any kind, and why the validation script proves
 * unreachability rather than asserting it.
 *
 * WHAT THIS STACK OWNS: the three security groups Xaviour adds to the shared
 * VPC — application, migration, database. They are free, they are the whole
 * boundary, and they belong together because ALB -> app -> database is one
 * statement about the network that should not be split across three files.
 *
 * WHAT IT DELIBERATELY DOES NOT DO: it creates no VPC, no subnet, no NAT, no
 * route, no interface endpoint, and no S3 gateway endpoint. The gateway endpoint
 * is free and was considered — it is skipped because it would add a prefix-list
 * route to the route table the LIVE landing page uses, and with tasks egressing
 * through the internet gateway there is no NAT data-processing charge for it to
 * save. Free is not the same as harmless.
 */
import * as ec2 from "aws-cdk-lib/aws-ec2";
import { Construct } from "constructs";
import { resourceName } from "../config/naming";
import { XaviourStack, type XaviourStackProps } from "./xaviour-stack";

export type NetworkStackProps = XaviourStackProps;

export class NetworkStack extends XaviourStack {
  /** The existing shared VPC, imported. Never created here. */
  readonly vpc: ec2.IVpc;
  /** The subnets the database goes in: route table with the local route and nothing else. */
  readonly dataSubnets: ec2.SubnetSelection;
  /** The subnets a future application task goes in. Public — see the file header. */
  readonly publicSubnets: ec2.SubnetSelection;
  /** The EXISTING load balancer's group, imported. The only group that accepts the internet. */
  readonly albSecurityGroup: ec2.ISecurityGroup;
  /** Fargate application tasks. Ingress from the ALB group only. */
  readonly appSecurityGroup: ec2.SecurityGroup;
  /** RDS. Accepts 5432 from the app and migration groups and from nothing else. */
  readonly dbSecurityGroup: ec2.SecurityGroup;
  /**
   * One-off schema-migration tasks. Deliberately NOT the app security group: the
   * migration path and the request-serving path should never be the same hole in
   * the database, so one can be revoked without touching the other.
   */
  readonly migrationSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);
    const env = props.environment;
    const name = (kind: string, qualifier?: string) => resourceName(env.envName, kind, qualifier);

    const net = env.network;
    if (!net) {
      throw new Error(
        "No reused-network inputs were supplied. This stack imports an existing VPC rather than " +
          "creating one, so it cannot synthesize without vpcId, vpcCidr, publicSubnetIds, " +
          "dataSubnetIds and albSecurityGroupId. Pass them with -c, or via XAVIOUR_VPC_ID and " +
          "friends. See config/environments.ts:ReusedNetwork.",
      );
    }

    /**
     * fromVpcAttributes, not fromLookup. `fromLookup` needs live credentials at
     * SYNTH time and writes a machine-specific cdk.context.json — this app must
     * synthesize offline and identically on any machine. The ids are injected
     * instead, and a wrong one fails the deploy rather than the review.
     *
     * The availability zones are the ones the subnets actually sit in; they are
     * passed positionally alongside the subnet ids, so the two lists must stay
     * in the same order.
     */
    this.vpc = ec2.Vpc.fromVpcAttributes(this, "SharedVpc", {
      vpcId: net.vpcId,
      vpcCidrBlock: net.vpcCidr,
      availabilityZones: env.availabilityZones,
      publicSubnetIds: [...net.publicSubnetIds],
      isolatedSubnetIds: [...net.dataSubnetIds],
    });

    this.publicSubnets = { subnetType: ec2.SubnetType.PUBLIC };
    this.dataSubnets = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };

    /**
     * The load balancer's group is imported, and imported IMMUTABLE.
     *
     * `mutable: false` is the load-bearing part. Without it, any `addIngressRule`
     * anywhere downstream in this app would silently edit the security group that
     * the LIVE landing page depends on. Marking it immutable turns that class of
     * mistake into a synth-time error instead of a production incident.
     */
    this.albSecurityGroup = ec2.SecurityGroup.fromSecurityGroupId(this, "AlbSg", net.albSecurityGroupId, {
      mutable: false,
    });

    /**
     * Egress for both task groups, stated honestly.
     *
     * WHAT IS TRUE: the groups start closed and reopen for exactly three things.
     * Nothing can reach them inbound except the ALB, and nothing reaches the
     * database except through the 5432 rule below.
     *
     * WHAT IS NOT TRUE, and would be easy to imply: that this is "controlled
     * egress to Google APIs". The 443 rule is 0.0.0.0/0. A container running
     * attacker code can POST anywhere that accepts TLS. What constrains what the
     * application DOES is the Phase 3 typed-action boundary, not the network —
     * the difference between constraining the app and constraining someone who
     * has replaced it.
     *
     * The three rules, each load-bearing:
     *   - 443 anywhere: Google APIs, Bedrock, ECR, CloudWatch Logs, Secrets Manager.
     *   - 53 to the VPC CIDR: the Amazon-provided resolver sits at VPC base + 2.
     *     Without it nothing resolves, and the failure looks like a network outage.
     *   - 123 to 169.254.169.123: Amazon Time Sync. Clock drift breaks SigV4 and
     *     OAuth validation, and surfaces as unrelated-looking auth errors.
     */
    const addBaselineEgress = (group: ec2.SecurityGroup): void => {
      group.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "HTTPS to any host: see the egress note in network-stack.ts");
      group.addEgressRule(ec2.Peer.ipv4(net.vpcCidr), ec2.Port.udp(53), "DNS (Amazon-provided resolver)");
      group.addEgressRule(ec2.Peer.ipv4(net.vpcCidr), ec2.Port.tcp(53), "DNS over TCP (large responses)");
      group.addEgressRule(ec2.Peer.ipv4("169.254.169.123/32"), ec2.Port.udp(123), "Amazon Time Sync");
    };

    this.appSecurityGroup = new ec2.SecurityGroup(this, "AppSg", {
      vpc: this.vpc,
      securityGroupName: name("app"),
      description: "Xaviour connected-product Fargate tasks: ingress from the ALB group only",
      allowAllOutbound: false,
    });
    addBaselineEgress(this.appSecurityGroup);

    /**
     * The ONE inbound rule, and the reason this design is acceptable at all.
     *
     * The peer is the ALB's security GROUP, not a CIDR. There is deliberately no
     * ec2.Peer.anyIpv4() rule on this group and there must never be one: the task
     * will carry a public IPv4 address, so a CIDR ingress rule here is the single
     * mistake that would make it genuinely reachable from the internet.
     */
    this.appSecurityGroup.addIngressRule(
      this.albSecurityGroup,
      ec2.Port.tcp(env.service.containerPort),
      "Application traffic from the shared ALB, and from nothing else",
    );

    this.migrationSecurityGroup = new ec2.SecurityGroup(this, "MigrationSg", {
      vpc: this.vpc,
      securityGroupName: name("db", "migration"),
      description: "Xaviour one-off schema migration tasks",
      allowAllOutbound: false,
    });
    addBaselineEgress(this.migrationSecurityGroup);
    // No ingress rule at all: a migration task is reached by nobody.

    this.dbSecurityGroup = new ec2.SecurityGroup(this, "DbSg", {
      vpc: this.vpc,
      securityGroupName: name("db"),
      description: "Xaviour connected-product RDS PostgreSQL",
      // A database has no reason to originate traffic. Closing egress turns a
      // compromised database into a dead end rather than a pivot point.
      allowAllOutbound: false,
    });
    this.dbSecurityGroup.addIngressRule(this.appSecurityGroup, ec2.Port.tcp(5432), "PostgreSQL from application tasks");
    this.dbSecurityGroup.addIngressRule(
      this.migrationSecurityGroup,
      ec2.Port.tcp(5432),
      "PostgreSQL from migration tasks",
    );

    // The database port is reached from the app and migration groups; those
    // groups need the matching egress rule or the connection never leaves.
    this.appSecurityGroup.addEgressRule(this.dbSecurityGroup, ec2.Port.tcp(5432), "PostgreSQL");
    this.migrationSecurityGroup.addEgressRule(this.dbSecurityGroup, ec2.Port.tcp(5432), "PostgreSQL");
  }
}
