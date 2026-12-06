/*
 * AppStack — Phase 5: the running application. Everything the foundation
 * deliberately stopped short of: the task definitions, the one Fargate
 * service, the target group, the listener rule on the EXISTING ALB, and the
 * app.xaviour.ai alias in the EXISTING hosted zone.
 *
 * Shape (approved frugal architecture): ONE ARM64 Fargate task in the PUBLIC
 * subnets with a public IPv4 (no NAT — egress to Google/AWS APIs goes out
 * directly; inbound is impossible because the app security group accepts only
 * the ALB's group). The database stays in the isolated data subnets.
 *
 * The image is pinned BY DIGEST — a tag can move after review, a digest
 * cannot. Synth refuses anything that is not a digest.
 *
 * Secrets: NOTHING here carries a secret value. The app reads its runtime
 * configuration and its database password itself, at runtime, under the task
 * role; the migration one-off does the same under the migration role. The
 * execution roles can pull the image and write logs — and nothing else.
 */
import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import { Construct } from "constructs";
import type { AppRouting } from "../config/environments";
import {
  appSecretName,
  invitedEmailsParamName,
  dbMasterSecretName,
  dbRuntimeSecretName,
  ecsClusterTaskArn,
  resourceName,
} from "../config/naming";
import { DATABASE_NAME } from "./data-stack";
import type { DataStack } from "./data-stack";
import type { FoundationStack } from "./foundation-stack";
import type { NetworkStack } from "./network-stack";
import type { SecurityStack } from "./security-stack";
import { XaviourStack, type XaviourStackProps } from "./xaviour-stack";

export interface AppStackProps extends XaviourStackProps {
  readonly network: NetworkStack;
  readonly security: SecurityStack;
  readonly data: DataStack;
  readonly foundation: FoundationStack;
  /** Image DIGEST (sha256:…) in the Xaviour ECR repository. */
  readonly imageDigest: string;
  /** The existing ALB/zone this app attaches to — ids injected, never looked up. */
  readonly routing: AppRouting;
}

/** app.xaviour.ai — the connected product; the apex stays with the landing page. */
export const APP_HOSTNAME = "app";

export class AppStack extends XaviourStack {
  readonly service: ecs.FargateService;

  constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props);
    const env = props.environment;
    const name = (kind: string, qualifier?: string) => resourceName(env.envName, kind, qualifier);
    const fqdn = `${APP_HOSTNAME}.${props.routing.zoneName}`;

    if (!props.imageDigest.startsWith("sha256:")) {
      throw new Error(
        `imageTag "${props.imageDigest}" is not an image digest. Production deploys pin sha256:… — ` +
          "a tag can be repointed after review; a digest cannot.",
      );
    }

    /**
     * Execution roles — one per task definition, so the APP's pipeline-facing
     * plumbing can never fetch the migration image context or vice versa.
     * Same trust pinning as the task roles: ecs-tasks, and only for tasks in
     * THIS cluster.
     */
    // Cluster-pinned trust works only for SERVICE-managed tasks; RunTask
    // standalone tasks need the region-wide ECS pin (AWS limitation — see the
    // note on the migration task role in security-stack.ts).
    const executionRole = (label: string, sourceArnPattern: string) =>
      new iam.Role(this, `${label}ExecutionRole`, {
        roleName: name(label.toLowerCase(), "execution"),
        assumedBy: new iam.PrincipalWithConditions(new iam.ServicePrincipal("ecs-tasks.amazonaws.com"), {
          ArnLike: { "aws:SourceArn": sourceArnPattern },
          StringEquals: { "aws:SourceAccount": this.account },
        }),
      });

    // Both execution roles use the region pin — the cluster-scoped SourceArn
    // fails launch authorization for service-managed tasks too (verified live).
    const appExecutionRole = executionRole("App", `arn:aws:ecs:${this.region}:${this.account}:*`);
    const migrationExecutionRole = executionRole("Migration", `arn:aws:ecs:${this.region}:${this.account}:*`);
    for (const role of [appExecutionRole, migrationExecutionRole]) {
      props.foundation.repository.grantPull(role);
      props.foundation.logGroup.grantWrite(role);
    }

    const image = ecs.ContainerImage.fromEcrRepository(props.foundation.repository, props.imageDigest);

    /** Environment both containers share. No secret VALUES — ids and hostnames only. */
    const commonEnv: Record<string, string> = {
      XAVIOUR_DB_NAME: DATABASE_NAME,
    };

    const svc = env.service;
    const appTaskDefinition = new ecs.FargateTaskDefinition(this, "AppTaskDefinition", {
      family: name("app"),
      cpu: svc.cpu,
      memoryLimitMiB: svc.memoryMiB,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
      taskRole: props.security.appTaskRole,
      executionRole: appExecutionRole,
    });
    appTaskDefinition.addContainer("app", {
      containerName: "app",
      image,
      portMappings: [{ containerPort: svc.containerPort }],
      logging: ecs.LogDrivers.awsLogs({ logGroup: props.foundation.logGroup, streamPrefix: "app" }),
      environment: {
        ...commonEnv,
        NODE_ENV: "production",
        XAVIOUR_ENV: "production",
        XAVIOUR_SECRETS: "aws",
        XAVIOUR_APP_SECRET_ID: appSecretName(env.envName),
        XAVIOUR_KMS_KEY_ID: props.security.tokenVaultKey.keyArn,
        XAVIOUR_DB_HOST: props.data.instance.dbInstanceEndpointAddress,
        XAVIOUR_DB_PORT: props.data.instance.dbInstanceEndpointPort,
        XAVIOUR_DB_USER: "xaviour_app",
        XAVIOUR_DB_RUNTIME_SECRET_ID: dbRuntimeSecretName(env.envName),
        XAVIOUR_APP_BASE_URL: `https://${fqdn}`,
        // Early Access allowlist: the dedicated SSM parameter (read-only for the app).
        XAVIOUR_INVITED_EMAILS_PARAM: invitedEmailsParamName(env.envName),
        // The ONE user-facing timezone (server/time/appTimezone.ts): Early
        // Access is Dublin-based; containers stay UTC for logs and timestamps.
        XAVIOUR_TIMEZONE: "Europe/Dublin",
      },
    });

    /**
     * The migration one-off: same image, different identity, no service. Run
     * with `aws ecs run-task` in the MIGRATION security group; the default
     * command applies db/migrations and aligns the runtime role's password.
     */
    const migrationTaskDefinition = new ecs.FargateTaskDefinition(this, "MigrationTaskDefinition", {
      family: name("db", "migrate"),
      cpu: 256,
      memoryLimitMiB: 512,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
      taskRole: props.security.migrationTaskRole,
      executionRole: migrationExecutionRole,
    });
    migrationTaskDefinition.addContainer("migrate", {
      containerName: "migrate",
      image,
      command: ["node", "apps/web/scripts/db-migrate-prod.mjs"],
      logging: ecs.LogDrivers.awsLogs({ logGroup: props.foundation.logGroup, streamPrefix: "migrate" }),
      environment: {
        ...commonEnv,
        XAVIOUR_DB_MASTER_SECRET_ID: dbMasterSecretName(env.envName),
        XAVIOUR_DB_RUNTIME_SECRET_ID: dbRuntimeSecretName(env.envName),
      },
    });

    /**
     * TEMPORARY one-off (invitedEmailsMigration): same image, the allowlist
     * migration identity, no service. `aws ecs run-task` once; it reads the
     * runtime secret, writes /xaviour/<env>/invited_emails, logs counts only.
     */
    if (props.security.allowlistMigrationRole) {
      const allowlistMigration = new ecs.FargateTaskDefinition(this, "AllowlistMigrationTaskDefinition", {
        family: name("allowlist", "migrate"),
        cpu: 256,
        memoryLimitMiB: 512,
        runtimePlatform: {
          cpuArchitecture: ecs.CpuArchitecture.ARM64,
          operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
        },
        taskRole: props.security.allowlistMigrationRole,
        executionRole: migrationExecutionRole,
      });
      allowlistMigration.addContainer("migrate", {
        containerName: "migrate",
        image,
        command: ["node", "apps/web/scripts/migrate-invited-emails.mjs"],
        logging: ecs.LogDrivers.awsLogs({ logGroup: props.foundation.logGroup, streamPrefix: "allowlist-migrate" }),
        environment: {
          ...commonEnv,
          XAVIOUR_APP_SECRET_ID: appSecretName(env.envName),
          XAVIOUR_INVITED_EMAILS_PARAM: invitedEmailsParamName(env.envName),
        },
      });
    }

    /**
     * IMMUTABLE re-import of the app group: the Network stack already models
     * the one ALB->task ingress rule, and CDK's auto-wiring would append a
     * duplicate (and try to edit the SHARED ALB group) if handed the mutable
     * construct. Immutable means: what the Network stack declares is all
     * there is.
     */
    const appSecurityGroup = ec2.SecurityGroup.fromSecurityGroupId(
      this,
      "AppSgImmutable",
      props.network.appSecurityGroup.securityGroupId,
      { mutable: false, allowAllOutbound: false },
    );

    /**
     * Bootstrap ordering: the FIRST deploy runs with zero tasks (-c
     * appBootstrap=true) so the stack can create the migration task definition
     * before any app task needs a migrated database — otherwise the circuit
     * breaker rolls back the initial CREATE. Redeploy without the flag to
     * start serving.
     */
    const bootstrap = this.node.tryGetContext("appBootstrap") === "true";
    this.service = new ecs.FargateService(this, "Service", {
      serviceName: name("app"),
      cluster: props.foundation.cluster,
      taskDefinition: appTaskDefinition,
      desiredCount: bootstrap ? 0 : svc.minCount,
      // Public subnet + public IP is the approved no-NAT egress path; the app
      // security group accepts inbound from the ALB group alone.
      assignPublicIp: true,
      vpcSubnets: props.network.publicSubnets,
      securityGroups: [appSecurityGroup],
      circuitBreaker: { enable: true, rollback: true },
      minHealthyPercent: 0, // one task: replace it, don't double it
      maxHealthyPercent: 100,
      enableExecuteCommand: false,
    });

    const targetGroup = new elbv2.ApplicationTargetGroup(this, "TargetGroup", {
      vpc: props.network.vpc,
      port: svc.containerPort,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [this.service],
      deregistrationDelay: cdk.Duration.seconds(30),
      healthCheck: {
        // Readiness, not liveness: a task joins the ALB only once its database
        // connection actually works.
        path: svc.healthCheckPath,
        healthyHttpCodes: "200",
        interval: cdk.Duration.seconds(30),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
    });

    const listener = elbv2.ApplicationListener.fromApplicationListenerAttributes(this, "HttpsListener", {
      listenerArn: props.routing.httpsListenerArn,
      securityGroup: props.network.albSecurityGroup,
    });
    new elbv2.ApplicationListenerRule(this, "AppHostRule", {
      listener,
      // Below dev(10)/green(15)/www(18)/apex(20) numerically = ABOVE them in
      // precedence would be wrong — pick a free priority that cannot shadow
      // the landing page's host rules: exact-host match on app.xaviour.ai only.
      priority: 12,
      conditions: [elbv2.ListenerCondition.hostHeaders([fqdn])],
      action: elbv2.ListenerAction.forward([targetGroup]),
    });

    const zone = route53.HostedZone.fromHostedZoneAttributes(this, "Zone", {
      hostedZoneId: props.routing.hostedZoneId,
      zoneName: props.routing.zoneName,
    });
    const alb = elbv2.ApplicationLoadBalancer.fromApplicationLoadBalancerAttributes(this, "Alb", {
      loadBalancerArn: props.routing.albArn,
      securityGroupId: props.network.albSecurityGroup.securityGroupId,
      loadBalancerDnsName: props.routing.albDnsName,
      loadBalancerCanonicalHostedZoneId: props.routing.albCanonicalZoneId,
    });
    new route53.ARecord(this, "AppAlias", {
      zone,
      recordName: APP_HOSTNAME,
      target: route53.RecordTarget.fromAlias(new targets.LoadBalancerTarget(alb)),
    });

    new cdk.CfnOutput(this, "AppUrl", { value: `https://${fqdn}` });
    new cdk.CfnOutput(this, "MigrationTaskDefinitionArn", { value: migrationTaskDefinition.taskDefinitionArn });
  }
}
