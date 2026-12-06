/*
 * FoundationStack — the compute foundation, and deliberately not the compute.
 *
 * WHAT THIS IS AND WHY IT STOPS WHERE IT DOES. Phase 4C builds the production
 * foundation for the connected product. It does NOT build the ECS service,
 * because `apps/web` has no deployable container artifact yet: the only
 * Dockerfile in the repository builds the landing page, `next.config.ts` has no
 * `output: "standalone"`, and there is no health endpoint. A task definition
 * pointing at an image that does not exist, or a service pinned to zero tasks,
 * would be scaffolding that looks like infrastructure. The service, the task
 * definition, the target group and the DNS record all arrive in Phase 5, with
 * the artifact.
 *
 * What IS here is the set of resources that are useful the moment they exist and
 * that other things need to reference:
 *   - the container repository, so the first image has somewhere to land;
 *   - the ECS cluster, because the task roles pin their trust to its ARN — the
 *     cluster is a security boundary before it is a compute boundary;
 *   - the application log group, so retention and the CMK are set BEFORE
 *     anything writes to it rather than after.
 *
 * All three are free or near-free at rest. None of them runs anything.
 */
import * as cdk from "aws-cdk-lib";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as logs from "aws-cdk-lib/aws-logs";
import { Construct } from "constructs";
import { clusterName, ecrRepositoryName, logGroupName } from "../config/naming";
import type { NetworkStack } from "./network-stack";
import type { SecurityStack } from "./security-stack";
import { XaviourStack, type XaviourStackProps } from "./xaviour-stack";

export interface FoundationStackProps extends XaviourStackProps {
  readonly network: NetworkStack;
  readonly security: SecurityStack;
}

export class FoundationStack extends XaviourStack {
  readonly repository: ecr.Repository;
  readonly cluster: ecs.Cluster;
  readonly logGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: FoundationStackProps) {
    super(scope, id, props);
    const env = props.environment;

    /**
     * A Xaviour-OWNED repository, not the landing page's `xaviour-web`.
     *
     * This reverses the earlier "reuse it" decision, for a concrete reason:
     * `xaviour-web` carries a keep-newest-25 lifecycle rule, and a shared
     * repository means a shared expiry policy. Enough landing-page releases
     * would expire the exact digest this service is pinned to. Running tasks
     * survive; the next task replacement fails with image-not-found, during an
     * incident. Repositories are free, so this is the one place where reuse
     * costs more than it saves. Push authority is the second reason: anything
     * able to push to the shared repository could introduce an image this
     * production service would pull.
     */
    this.repository = new ecr.Repository(this, "Repository", {
      repositoryName: ecrRepositoryName(env.envName),
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      imageScanOnPush: true,
      encryption: ecr.RepositoryEncryption.AES_256,
      // Production image history is evidence: never auto-delete the repository.
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      emptyOnDelete: false,
      lifecycleRules: [
        {
          description: "Expire untagged layers quickly; they are never deployable.",
          tagStatus: ecr.TagStatus.UNTAGGED,
          maxImageAge: cdk.Duration.days(7),
          rulePriority: 1,
        },
        {
          description: "Keep the newest 30 release images for rollback.",
          tagStatus: ecr.TagStatus.ANY,
          maxImageCount: 30,
          rulePriority: 2,
        },
      ],
    });

    /**
     * The log group is declared here rather than left to ECS.
     *
     * ECS creates a log group on first write with NO retention — kept forever,
     * billed forever — and with the AWS-owned key. Declaring it first is the
     * only way to set both in IaC. Application logs can carry user-adjacent
     * metadata, so they get the customer-managed data key rather than the
     * AWS-owned default.
     */
    this.logGroup = new logs.LogGroup(this, "AppLogGroup", {
      logGroupName: logGroupName(env.envName, "app"),
      retention: env.logRetention,
      encryptionKey: props.security.dataKey,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    /**
     * The cluster exists in Phase 4C because it is a SECURITY boundary before it
     * is a compute one: the application and migration task roles trust
     * ecs-tasks.amazonaws.com only for tasks whose `aws:SourceArn` is inside
     * THIS cluster. Without the cluster the roles cannot be pinned, and
     * `aws:SourceAccount` alone is not a control in an account that runs a
     * second, unrelated ECS workload.
     *
     * The name comes from the shared helper rather than being spelled here: the
     * task-role trust policies build the same ARN from the same function, and
     * the two places that spell it must not be able to drift apart.
     *
     * An empty cluster costs nothing.
     */
    this.cluster = new ecs.Cluster(this, "Cluster", {
      clusterName: clusterName(env.envName),
      vpc: props.network.vpc,
      containerInsightsV2: env.pendingApproval.containerInsights
        ? ecs.ContainerInsights.ENABLED
        : ecs.ContainerInsights.DISABLED,
    });

    new cdk.CfnOutput(this, "RepositoryUri", { value: this.repository.repositoryUri });
    new cdk.CfnOutput(this, "ClusterArn", { value: this.cluster.clusterArn });
  }
}
