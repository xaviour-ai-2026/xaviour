/*
 * DataStack — the PostgreSQL instance and nothing else.
 *
 * WHY THIS BOUNDARY: this is the only stateful resource in the platform. It has
 * a different change rate from everything around it (the compute stack changes
 * on every deploy; this one changes a few times a year), a different failure
 * mode (a rollback here can mean data loss, not a restarted task), and a
 * different removal policy. Keeping it separate means a routine application
 * deploy physically cannot produce a changeset that touches the database.
 *
 * WHY A DEDICATED INSTANCE, decided on evidence rather than preference. The
 * account already runs `xaviour-db` for the landing page, and Phase 4C examined
 * reusing it. Three findings ruled it out:
 *   - it runs the `default.postgres16` parameter group, so `rds.force_ssl` is
 *     unset. Enforcing TLS there needs a custom parameter group AND a reboot of
 *     the live landing-page database;
 *   - it is encrypted with the AWS-MANAGED `aws/rds` key, which delegates
 *     decrypt to any account principal. A CMK cannot be swapped in place — it
 *     needs snapshot, copy-with-new-key, restore;
 *   - it would put the public waitlist and restricted-scope Gmail data on one
 *     t4g.micro, separated only by PostgreSQL roles.
 * So connected-product data gets its own instance: same shared VPC, but the
 * isolated subnets, its own CMK, its own credentials, TLS enforced from the
 * first connection.
 *
 * Approved design: PostgreSQL 17, single-AZ t4g for Early Access (Multi-AZ is
 * the documented upgrade), gp3 with a bounded autoscaling ceiling, encrypted
 * with the customer-managed data key, deletion protection on, TLS enforced at
 * the engine AND expected of the client, automated backups with tags copied to
 * snapshots, engine logs to CloudWatch with an explicit retention.
 *
 * NOT created, deliberately: RDS Proxy (it answers connection-pool exhaustion,
 * which Early Access volume will not produce), read replicas, Performance
 * Insights, IAM database authentication.
 */
import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import * as rds from "aws-cdk-lib/aws-rds";
import * as sm from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";
import { dbMasterSecretName, rdsLogGroupName, resourceName } from "../config/naming";
import type { NetworkStack } from "./network-stack";
import type { SecurityStack } from "./security-stack";
import { XaviourStack, type XaviourStackProps } from "./xaviour-stack";

export interface DataStackProps extends XaviourStackProps {
  readonly network: NetworkStack;
  readonly security: SecurityStack;
}

/** Logical database created inside the instance; the application connects to this, never to `postgres`. */
export const DATABASE_NAME = "xaviour";

/** The engine log stream RDS exports. `postgresql` carries connection and error records. */
const EXPORTED_LOG_TYPE = "postgresql";

export class DataStack extends XaviourStack {
  readonly instance: rds.DatabaseInstance;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);
    const env = props.environment;
    const db = env.database;
    const instanceIdentifier = resourceName(env.envName, "db");

    /**
     * rds.force_ssl = 1 rejects any non-TLS connection at the engine, so an
     * application misconfiguration cannot silently downgrade to plaintext on the
     * private network. The client side is the other half: the application
     * connects with sslmode=verify-full against the pinned CA below, because
     * force_ssl guarantees encryption, not identity.
     *
     * Connection logging is on because the logs now go somewhere with a
     * retention period — "who connected as which role, when" is the record you
     * want on the day someone asks whether the application ever authenticated as
     * the schema owner.
     */
    const parameterGroup = new rds.ParameterGroup(this, "ParameterGroup", {
      engine: rds.DatabaseInstanceEngine.postgres({ version: db.engineVersion }),
      description: "Xaviour PostgreSQL: TLS required, connections logged",
      parameters: {
        "rds.force_ssl": "1",
        log_connections: "1",
        log_disconnections: "1",
      },
    });

    /**
     * The log group is created here rather than left to RDS.
     *
     * RDS creates `/aws/rds/instance/<id>/postgresql` on its first export if it
     * does not exist — with no retention (logs kept forever, billed forever) and
     * with the AWS-owned key. Declaring it first is the only way to set both in
     * IaC, and it avoids CDK's `cloudwatchLogsRetention` prop, which deploys a
     * custom-resource Lambda holding logs:PutRetentionPolicy on every log group
     * in the account.
     */
    const engineLogGroup = new logs.LogGroup(this, "EngineLogGroup", {
      logGroupName: rdsLogGroupName(instanceIdentifier, EXPORTED_LOG_TYPE),
      retention: env.logRetention,
      encryptionKey: props.security.dataKey,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.instance = new rds.DatabaseInstance(this, "Database", {
      instanceIdentifier,
      engine: rds.DatabaseInstanceEngine.postgres({ version: db.engineVersion }),
      instanceType: db.instanceType,
      vpc: props.network.vpc,
      // Isolated subnets: the route table carries the local route only. There is
      // no path from the database to the internet even if a security group is
      // later loosened by mistake.
      // The two subnets whose route table holds ONLY the local route — verified in
      // Phase 4C against the live account, and the reason no NAT gateway is needed.
      vpcSubnets: props.network.dataSubnets,
      securityGroups: [props.network.dbSecurityGroup],
      // Explicit rather than relying on the subnet placement — the two controls
      // are independent and a security review should be able to read both.
      publiclyAccessible: false,
      multiAz: db.multiAz,
      allocatedStorage: db.allocatedStorageGb,
      // A full disk is an outage. Autoscaling storage costs nothing until it is used.
      maxAllocatedStorage: db.maxAllocatedStorageGb,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      storageEncryptionKey: props.security.dataKey,
      parameterGroup,
      databaseName: DATABASE_NAME,
      /**
       * The OWNING credential. Generated, rotated out of band, never present in
       * source or in the template. Only the migration role can read it — the
       * application uses the separate NOBYPASSRLS login in the security stack.
       * The name is fixed so the security stack can grant read access by ARN
       * without depending on this stack.
       */
      credentials: rds.Credentials.fromGeneratedSecret("xaviour_owner", {
        secretName: dbMasterSecretName(env.envName),
        // The policy-locked handle, NOT the key object: handing the key itself to
        // a Secret makes CDK append `Allow …:root via secretsmanager` to the key
        // policy. See SecurityStack.policyLockedHandleTo().
        encryptionKey: props.security.dataKeyHandle,
      }),
      // Pinned CA. The rds-ca-2019 expiry took people down because the CA was
      // implicit; naming it makes the next rotation a scheduled change, not a surprise.
      caCertificate: rds.CaCertificate.RDS_CA_RSA2048_G1,
      backupRetention: db.backupRetention,
      deleteAutomatedBackups: false,
      // Without this, a snapshot restored six months from now has no Project tag
      // and is indistinguishable from the other workload's snapshots on the bill.
      copyTagsToSnapshot: true,
      deletionProtection: db.deletionProtection,
      autoMinorVersionUpgrade: true,
      cloudwatchLogsExports: [EXPORTED_LOG_TYPE],
      // Belt and braces with deletionProtection: even `cdk destroy` leaves the
      // instance standing. Removing a database must be a deliberate, manual act.
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // The group has to exist before the instance publishes into it, otherwise RDS
    // creates its own with no retention and the declaration above is decorative.
    this.instance.node.addDependency(engineLogGroup);

    this.denyMasterCredentialReadsFromOutside(props);
  }

  /**
   * A resource policy on the GENERATED master credential: only the migration role
   * (and the deploying principal, which CloudFormation uses to attach the
   * connection details to the secret) may read it.
   *
   * WHY A DENY rather than an allow-list: Secrets Manager resource policies are
   * additive, so an allow-only policy excludes nobody — a principal from the
   * unrelated workload holding `secretsmanager:GetSecretValue` on `*` is still
   * allowed, because in the same account either policy alone is enough. Deny is
   * the only construct that subtracts. See the identical note in
   * SecurityStack.denySecretReadsFromOutside().
   *
   * This is also where the credential split stops being a matter of trust in two
   * identity policies: the application role is not on this list, so even a widened
   * identity policy would not let the request-serving path read the login that
   * bypasses row-level security.
   */
  private denyMasterCredentialReadsFromOutside(props: DataStackProps): void {
    const secret = this.instance.secret;
    if (!secret) return;

    const policy = new sm.ResourcePolicy(this, "MasterSecretPolicy", { secret });
    policy.document.addStatements(
      new iam.PolicyStatement({
        sid: "DenyReadsFromPrincipalsOutsideXaviour",
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"],
        resources: ["*"],
        conditions: {
          StringNotEquals: {
            "aws:PrincipalArn": [
              props.security.migrationTaskRole.roleArn,
              ...props.environment.deploymentPrincipalArns,
            ],
          },
        },
      }),
    );
    (policy.node.defaultChild as sm.CfnResourcePolicy).blockPublicPolicy = true;
  }
}
