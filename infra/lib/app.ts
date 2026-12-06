/*
 * XaviourApp — the serving layer, per the approved topology:
 *   ACM (xaviour.ai + *.xaviour.ai, DNS-validated in the existing zone)
 *   → one shared ALB (HTTP→HTTPS redirect; host rules split dev/prod)
 *   → one ECS cluster with two Fargate services in the existing PUBLIC subnets
 *     (public IP for image pull — no NAT; ingress restricted to the ALB SG)
 *   DEV  = rolling deployment,  host dev.xaviour.ai
 *   PROD = native ECS BLUE_GREEN: two target groups + a test-listener rule on
 *          green.xaviour.ai so a green revision is smoke-tested before the
 *          production rule is shifted; bake time allows instant rollback.
 * Promotion gates (mandatory): /healthz stays the ALB health check (liveness
 * only, DB-independent). /readyz (200 only when PostgreSQL answers) is the
 * REQUIRED validation step — a DEV deploy is not validated until
 * dev.xaviour.ai/readyz returns 200, and a PROD blue/green promotion MUST be
 * aborted (rollback within bake time) if green.xaviour.ai/readyz is not 200.
 * DNS: dev.xaviour.ai and green.xaviour.ai always; the PUBLIC records
 * (xaviour.ai + www) are only created with -c prodDns=true so the apex
 * cutover is an explicit, separate decision.
 */
import * as cdk from "aws-cdk-lib";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as r53 from "aws-cdk-lib/aws-route53";
import * as r53t from "aws-cdk-lib/aws-route53-targets";
import { Construct } from "constructs";
import { XaviourBase } from "./base";
import { XaviourDb } from "./db";
import { infraInputs } from "./deploy-inputs";

const ZONE_ID = infraInputs().hostedZoneId; // from the environment, never from source
const ZONE_NAME = "xaviour.ai";

export class XaviourApp extends cdk.Stack {
  constructor(scope: Construct, id: string, base: XaviourBase, db: XaviourDb, props: cdk.StackProps) {
    super(scope, id, props);
    const prodDns = this.node.tryGetContext("prodDns") === "true";

    const zone = r53.HostedZone.fromHostedZoneAttributes(this, "Zone", { hostedZoneId: ZONE_ID, zoneName: ZONE_NAME });
    const cert = new acm.Certificate(this, "Cert", {
      domainName: ZONE_NAME,
      subjectAlternativeNames: [`*.${ZONE_NAME}`],
      validation: acm.CertificateValidation.fromDns(zone),
    });

    // ── shared ALB ──
    const alb = new elbv2.ApplicationLoadBalancer(this, "Alb", {
      loadBalancerName: "xaviour",
      vpc: base.vpc,
      internetFacing: true,
      securityGroup: base.albSg,
      vpcSubnets: { subnets: base.vpc.publicSubnets },
    });
    alb.addListener("Http", { port: 80, defaultAction: elbv2.ListenerAction.redirect({ protocol: "HTTPS", port: "443", permanent: true }) });

    const mkTg = (name: string) => new elbv2.ApplicationTargetGroup(this, name, {
      targetGroupName: `xaviour-${name.toLowerCase()}`,
      vpc: base.vpc, port: 8080, protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      healthCheck: { path: "/healthz", healthyThresholdCount: 2, unhealthyThresholdCount: 3, interval: cdk.Duration.seconds(15), timeout: cdk.Duration.seconds(5) },
      deregistrationDelay: cdk.Duration.seconds(15),
    });
    const tgDev = mkTg("Dev");
    const tgBlue = mkTg("Blue");
    const tgGreen = mkTg("Green");

    const https = alb.addListener("Https", {
      port: 443,
      certificates: [cert],
      // Same TLS 1.2/1.3 ciphers as RECOMMENDED_TLS plus the hybrid post-quantum key exchange (X25519MLKEM768).
      // Applied live on 2026-12-03; declared here so a later deploy of this stack does not silently revert it.
      sslPolicy: elbv2.SslPolicy.TLS13_12_PQ,
      // Unknown hosts get a quiet 404 rather than someone else's environment.
      defaultAction: elbv2.ListenerAction.fixedResponse(404, { contentType: "text/plain", messageBody: "Not found" }),
    });
    const devRule = new elbv2.ApplicationListenerRule(this, "DevRule", {
      listener: https, priority: 10,
      conditions: [elbv2.ListenerCondition.hostHeaders([`dev.${ZONE_NAME}`])],
      action: elbv2.ListenerAction.forward([tgDev]),
    });
    // PROD production rule (blue) and the green test rule ECS shifts between.
    const prodRule = new elbv2.ApplicationListenerRule(this, "ProdRule", {
      listener: https, priority: 20,
      conditions: [elbv2.ListenerCondition.hostHeaders([ZONE_NAME, `www.${ZONE_NAME}`])],
      action: elbv2.ListenerAction.forward([tgBlue]),
    });
    const greenRule = new elbv2.ApplicationListenerRule(this, "GreenTestRule", {
      listener: https, priority: 15,
      conditions: [elbv2.ListenerCondition.hostHeaders([`green.${ZONE_NAME}`])],
      action: elbv2.ListenerAction.forward([tgGreen]),
    });

    // ── cluster + task definitions ──
    const cluster = new ecs.Cluster(this, "Cluster", { clusterName: "xaviour", vpc: base.vpc, containerInsightsV2: ecs.ContainerInsights.ENABLED });
    const image = ecs.ContainerImage.fromEcrRepository(base.repo, this.node.tryGetContext("imageTag") ?? "bootstrap");

    const mkTask = (env: "dev" | "prod") => {
      const task = new ecs.FargateTaskDefinition(this, `Task${env}`, {
        family: `xaviour-web-${env}`, cpu: 256, memoryLimitMiB: 512,
        runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.ARM64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
      });
      task.addContainer("web", {
        image,
        containerName: "web",
        portMappings: [{ containerPort: 8080 }],
        environment: { XAVIOUR_ENV: env, PORT: "8080" },
        // Each env receives ONLY its own app-role secret (never the master, never
        // the other env's) — the role itself can connect only to xaviour_<env>.
        secrets: { DB_SECRET_JSON: ecs.Secret.fromSecretsManager(db.appSecrets[env]) },
        logging: ecs.LogDriver.awsLogs({ logGroup: base.logGroups[env], streamPrefix: "web" }),
        healthCheck: { command: ["CMD-SHELL", "wget -qO- http://localhost:8080/healthz || exit 1"], interval: cdk.Duration.seconds(20), retries: 3, startPeriod: cdk.Duration.seconds(10) },
      });
      // Transactional email: the ONLY AWS permission the app task role holds —
      // ses:SendEmail scoped to the verified xaviour.ai identity, nothing else.
      // Both identity ARNs: SES authorizes against the MOST SPECIFIC identity,
      // and the operator mailbox (XAVIOUR_SES_ADDRESS_IDENTITY) exists as its own address identity.
      task.addToTaskRolePolicy(new iam.PolicyStatement({
        // SendRawEmail included: SESv2 SendEmail with raw MIME content (the
        // CID-embedded logo) authorizes as ses:SendRawEmail.
        actions: ["ses:SendEmail", "ses:SendRawEmail"],
        resources: [
          `arn:aws:ses:eu-west-1:${this.account}:identity/xaviour.ai`,
          ...(infraInputs().sesAddressIdentity ? [`arn:aws:ses:eu-west-1:${this.account}:identity/${infraInputs().sesAddressIdentity}`] : []),
        ],
      }));
      return task;
    };

    const publicSubnets: ecs.CfnService.AwsVpcConfigurationProperty = {
      subnets: base.vpc.publicSubnets.map((s) => s.subnetId),
      assignPublicIp: "ENABLED", // image pull without NAT; ingress still ALB-only via SG
      securityGroups: [],
    };

    // DEV — plain rolling deployment.
    const devSvc = new ecs.FargateService(this, "SvcDev", {
      serviceName: "xaviour-dev",
      cluster, taskDefinition: mkTask("dev"), desiredCount: 1,
      assignPublicIp: true,
      vpcSubnets: { subnets: base.vpc.publicSubnets },
      securityGroups: [base.svcSg.dev],
      minHealthyPercent: 100, maxHealthyPercent: 200,
      circuitBreaker: { enable: true, rollback: true },
    });
    devSvc.attachToApplicationTargetGroup(tgDev);
    devSvc.node.addDependency(devRule);

    // PROD — native ECS blue/green: strategy + alternate target group + listener rules.
    const prodSvc = new ecs.FargateService(this, "SvcProd", {
      serviceName: "xaviour-prod",
      cluster, taskDefinition: mkTask("prod"), desiredCount: 1,
      assignPublicIp: true,
      vpcSubnets: { subnets: base.vpc.publicSubnets },
      securityGroups: [base.svcSg.prod],
      minHealthyPercent: 100, maxHealthyPercent: 200,
    });
    prodSvc.attachToApplicationTargetGroup(tgBlue);
    prodSvc.node.addDependency(prodRule);
    prodSvc.node.addDependency(greenRule);

    // ECS needs a role to shift the listener rules during blue/green.
    const bgRole = new iam.Role(this, "BlueGreenRole", {
      roleName: "xaviour-ecs-bluegreen",
      assumedBy: new iam.ServicePrincipal("ecs.amazonaws.com"),
      inlinePolicies: {
        shift: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ["elasticloadbalancing:ModifyListener", "elasticloadbalancing:ModifyRule", "elasticloadbalancing:DescribeListeners", "elasticloadbalancing:DescribeRules", "elasticloadbalancing:DescribeTargetGroups", "elasticloadbalancing:DescribeTargetHealth", "elasticloadbalancing:RegisterTargets", "elasticloadbalancing:DeregisterTargets"],
              resources: ["*"], // ELB Describe*/Modify on rules created in this stack; ARNs are not known pre-deploy
            }),
          ],
        }),
      },
    });
    const cfn = prodSvc.node.defaultChild as ecs.CfnService;
    cfn.deploymentConfiguration = {
      strategy: "BLUE_GREEN",
      bakeTimeInMinutes: 10,
      maximumPercent: 200,
      minimumHealthyPercent: 100,
      deploymentCircuitBreaker: { enable: true, rollback: true },
    };
    cfn.addPropertyOverride("LoadBalancers.0.AdvancedConfiguration", {
      AlternateTargetGroupArn: tgGreen.targetGroupArn,
      ProductionListenerRule: prodRule.listenerRuleArn,
      TestListenerRule: greenRule.listenerRuleArn,
      RoleArn: bgRole.roleArn,
    });

    // ── one-off DB bootstrap task (never a service) ──
    // Creates xaviour_dev/xaviour_prod databases + per-env roles and locks
    // CONNECT + schema privileges down so each role reaches only its own
    // database. Runs with its OWN security group (xaviour-db-bootstrap) and
    // its OWN task/execution roles — the only roles that can read
    // xaviour/master/db; the app services' roles are granted only their own
    // env secret. Run manually:
    //   aws ecs run-task --cluster xaviour --launch-type FARGATE \
    //     --task-definition xaviour-db-bootstrap \
    //     --network-configuration "awsvpcConfiguration={subnets=[<public subnets>],securityGroups=[<xaviour-db-bootstrap sg>],assignPublicIp=ENABLED}"
    const bootstrapTaskRole = new iam.Role(this, "DbBootstrapTaskRole", {
      roleName: "xaviour-db-bootstrap-task",
      assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com"),
      description: "Xaviour db-bootstrap/admin task - SES send + ECS Exec channel only",
    });
    // ECS Exec (SSM channel) for the owner CLI — admin output reaches the
    // operator's terminal only, never CloudWatch.
    bootstrapTaskRole.addToPolicy(new iam.PolicyStatement({
      actions: ["ssmmessages:CreateControlChannel", "ssmmessages:CreateDataChannel", "ssmmessages:OpenControlChannel", "ssmmessages:OpenDataChannel"],
      resources: ["*"], // channel APIs do not support resource scoping
    }));
    const bootstrapTask = new ecs.FargateTaskDefinition(this, "TaskDbBootstrap", {
      family: "xaviour-db-bootstrap", cpu: 256, memoryLimitMiB: 512,
      taskRole: bootstrapTaskRole,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.ARM64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
    });
    bootstrapTask.addContainer("bootstrap", {
      image,
      containerName: "bootstrap",
      command: ["node", "db-bootstrap.js"],
      secrets: {
        MASTER_SECRET_JSON: ecs.Secret.fromSecretsManager(db.masterSecret),
        DEV_SECRET_JSON: ecs.Secret.fromSecretsManager(db.appSecrets.dev),
        PROD_SECRET_JSON: ecs.Secret.fromSecretsManager(db.appSecrets.prod),
      },
      logging: ecs.LogDriver.awsLogs({ logGroup: base.logGroups.dev, streamPrefix: "db-bootstrap" }),
    });

    // ── DNS ──
    const albTarget = r53.RecordTarget.fromAlias(new r53t.LoadBalancerTarget(alb));
    new r53.ARecord(this, "DevA", { zone, recordName: "dev", target: albTarget });
    new r53.ARecord(this, "GreenA", { zone, recordName: "green", target: albTarget });
    if (prodDns) {
      new r53.ARecord(this, "ApexA", { zone, target: albTarget });
      new r53.ARecord(this, "WwwA", { zone, recordName: "www", target: albTarget });
    }

    new cdk.CfnOutput(this, "AlbDns", { value: alb.loadBalancerDnsName });
  }
}
