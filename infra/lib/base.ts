/*
 * XaviourBase — shared plumbing both environments sit on:
 *   · the account's existing default VPC (imported, never modified)
 *   · NEW private DB subnets (no internet route at all) + their route table
 *   · security groups: ALB → services → databases, nothing else
 *   · one ECR repository (immutable tags — the same digest is promoted dev→prod)
 *   · CloudWatch log groups per environment
 * Approved topology 2026-08-22: Fargate stays in the existing public subnets
 * (no NAT cost) with ingress from the ALB only; RDS moves to the new private
 * subnets and is never publicly accessible.
 */
import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as logs from "aws-cdk-lib/aws-logs";
import { Construct } from "constructs";
import { infraInputs } from "./deploy-inputs";

// The existing VPC and its public subnets (1a, 1b, 1c) come from the environment, never from source.
export const VPC_ID = infraInputs().vpcId;
export const PUBLIC_SUBNETS = infraInputs().publicSubnetIds;
/** CIDRs for the new DB subnets — far outside the default /20s (172.31.0-47). */
const DB_SUBNET_CIDRS: [string, string][] = [["172.31.240.0/24", "eu-west-1a"], ["172.31.241.0/24", "eu-west-1b"]];

export class XaviourBase extends cdk.Stack {
  readonly vpc: ec2.IVpc;
  readonly albSg: ec2.SecurityGroup;
  readonly svcSg: Record<"dev" | "prod", ec2.SecurityGroup>;
  readonly dbSg: Record<"dev" | "prod", ec2.SecurityGroup>;
  /** Dedicated SG for the one-off db-bootstrap task — never shared with the app services. */
  readonly bootstrapSg: ec2.SecurityGroup;
  readonly dbSubnetIds: string[];
  readonly repo: ecr.Repository;
  readonly logGroups: Record<"dev" | "prod", logs.LogGroup>;

  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);

    this.vpc = ec2.Vpc.fromVpcAttributes(this, "DefaultVpc", {
      vpcId: VPC_ID,
      availabilityZones: ["eu-west-1a", "eu-west-1b", "eu-west-1c"],
      publicSubnetIds: PUBLIC_SUBNETS,
      vpcCidrBlock: "172.31.0.0/16",
    });

    // ── private DB subnets: a route table with ONLY the local route ──
    const dbRouteTable = new ec2.CfnRouteTable(this, "DbRouteTable", {
      vpcId: VPC_ID,
      tags: [{ key: "Name", value: "xaviour-db-private" }],
    });
    this.dbSubnetIds = DB_SUBNET_CIDRS.map(([cidr, az], i) => {
      const subnet = new ec2.CfnSubnet(this, `DbSubnet${i + 1}`, {
        vpcId: VPC_ID,
        cidrBlock: cidr,
        availabilityZone: az,
        mapPublicIpOnLaunch: false,
        tags: [{ key: "Name", value: `xaviour-db-${az}` }],
      });
      new ec2.CfnSubnetRouteTableAssociation(this, `DbSubnetAssoc${i + 1}`, {
        subnetId: subnet.ref,
        routeTableId: dbRouteTable.ref,
      });
      return subnet.ref;
    });

    // ── security groups: ALB(80/443 world) → svc(8080 from ALB) → db(5432 from its own svc) ──
    this.albSg = new ec2.SecurityGroup(this, "AlbSg", {
      vpc: this.vpc, securityGroupName: "xaviour-alb",
      description: "Xaviour ALB: public HTTP/HTTPS", allowAllOutbound: true,
    });
    this.albSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), "HTTP (redirects to HTTPS)");
    this.albSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "HTTPS");

    const mkSvcSg = (env: string) => {
      const sg = new ec2.SecurityGroup(this, `SvcSg${env}`, {
        vpc: this.vpc, securityGroupName: `xaviour-svc-${env.toLowerCase()}`,
        description: `Xaviour ${env} service: ingress from the ALB only`, allowAllOutbound: true,
      });
      sg.addIngressRule(this.albSg, ec2.Port.tcp(8080), "app traffic from the ALB");
      return sg;
    };
    const mkDbSg = (env: string, svc: ec2.SecurityGroup) => {
      const sg = new ec2.SecurityGroup(this, `DbSg${env}`, {
        vpc: this.vpc, securityGroupName: `xaviour-db-${env.toLowerCase()}`,
        description: `Xaviour ${env} PostgreSQL: ingress from its own service only`, allowAllOutbound: false,
      });
      sg.addIngressRule(svc, ec2.Port.tcp(5432), `PostgreSQL from xaviour-svc-${env.toLowerCase()}`);
      return sg;
    };
    const svcDev = mkSvcSg("Dev"), svcProd = mkSvcSg("Prod");
    this.svcSg = { dev: svcDev, prod: svcProd };
    this.dbSg = { dev: mkDbSg("Dev", svcDev), prod: mkDbSg("Prod", svcProd) };

    // Dedicated bootstrap SG: the one-off db-bootstrap task runs with THIS,
    // never with a service SG. Egress open (Secrets Manager/ECR over the
    // public path); DB ingress granted explicitly on both DB SGs below.
    this.bootstrapSg = new ec2.SecurityGroup(this, "BootstrapSg", {
      vpc: this.vpc, securityGroupName: "xaviour-db-bootstrap",
      description: "Xaviour one-off DB bootstrap task", allowAllOutbound: true,
    });
    this.dbSg.dev.addIngressRule(this.bootstrapSg, ec2.Port.tcp(5432), "PostgreSQL from xaviour-db-bootstrap");
    this.dbSg.prod.addIngressRule(this.bootstrapSg, ec2.Port.tcp(5432), "PostgreSQL from xaviour-db-bootstrap");

    // ── one immutable image repository for both environments ──
    this.repo = new ecr.Repository(this, "Repo", {
      repositoryName: "xaviour-web",
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      imageScanOnPush: true,
      lifecycleRules: [{ description: "keep the newest 25 images", maxImageCount: 25 }],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.logGroups = {
      dev: new logs.LogGroup(this, "LogsDev", { logGroupName: "/xaviour/dev/web", retention: logs.RetentionDays.ONE_MONTH, removalPolicy: cdk.RemovalPolicy.DESTROY }),
      prod: new logs.LogGroup(this, "LogsProd", { logGroupName: "/xaviour/prod/web", retention: logs.RetentionDays.THREE_MONTHS, removalPolicy: cdk.RemovalPolicy.RETAIN }),
    };

    new cdk.CfnOutput(this, "RepoUri", { value: this.repo.repositoryUri });
  }
}
