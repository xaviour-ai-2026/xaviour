/*
 * SecurityStack — the keys, the secrets and the two identities that are allowed
 * to touch customer data.
 *
 * WHY THIS BOUNDARY: these resources outlive everything else. Delete the compute
 * stack and you rebuild it in ten minutes; delete the token-vault CMK and every
 * OAuth token Xaviour has ever stored is permanently unreadable. They therefore
 * sit in a stack that has no reason to change during a normal deploy, with
 * RETAIN on the things that cannot be recreated.
 *
 * WHY THE TASK ROLES ARE HERE and not in the compute stack: a KMS key policy
 * names its principals. If the key lived here and the role lived in compute, the
 * two stacks would need each other's outputs in both directions — a
 * CloudFormation deadlock. The rule applied instead: the stack that owns a key
 * also owns the identities that key trusts. Compute keeps only the task
 * EXECUTION role, which pulls images and writes logs and has no data access.
 *
 * TWO CMKs, and the second one earns its place:
 *   - token vault: the application wraps per-account data keys with it, under a
 *     mandatory encryption context. Tight policy, one principal.
 *   - data: RDS storage, Secrets Manager, log groups. Broad AWS service use, so
 *     a much wider policy — which is exactly why it must not be the same key as
 *     the one protecting tokens.
 *
 * THREE ROLES, and the application role is deliberately the weakest:
 *   - execution (compute stack): pull image, write logs. No data access at all.
 *   - application (here): token vault, its own secrets, Bedrock. NO schema
 *     rights and no access to the owning database credential.
 *   - migration (here): the owning database credential only. No token vault, no
 *     Bedrock, no application secret.
 *
 * WHAT THIS FILE ASSUMES ABOUT THE ACCOUNT: it is SHARED with an unrelated
 * workload, and region separation is not a security boundary. Three of the
 * controls below exist only because of that, and each replaces something that
 * reads as safe and is not:
 *   - key policies name their principals instead of delegating to the account
 *     root, because "Allow kms:* to :root" means "whatever IAM says", and IAM
 *     here also says things about other people's roles;
 *   - the task roles trust ECS for tasks in the XAVIOUR cluster, not merely for
 *     tasks in this account, which the other workload also has;
 *   - the secrets carry resource policies that DENY, because Secrets Manager
 *     unions identity and resource policy, so an allow-only policy excludes
 *     nobody.
 */
import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as kms from "aws-cdk-lib/aws-kms";
import * as sm from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";
import { UNRESOLVED_ACCOUNT_ID } from "../config/environments";
import {
  TOKEN_VAULT_ACCOUNT_REF_CONTEXT_KEY,
  TOKEN_VAULT_ACCOUNT_REF_PATTERN,
  TOKEN_VAULT_PURPOSE,
  TOKEN_VAULT_PURPOSE_CONTEXT_KEY,
  appSecretName,
  invitedEmailsParamName,
  openAiSecretName,
  dbMasterSecretName,
  dbRuntimeSecretName,
  ecsClusterTaskArn,
  kmsAlias,
  resourceName,
} from "../config/naming";
import { XaviourStack, type XaviourStackProps } from "./xaviour-stack";

export type SecurityStackProps = XaviourStackProps & {
  /** TEMPORARY: synthesize the one-off allowlist migration role (see PlatformInputs). */
  readonly invitedEmailsMigration?: boolean;
};

/**
 * What ADMINISTERING a key means, as a list, with every cryptographic action
 * deliberately absent: no Encrypt, no Decrypt, no ReEncrypt*, no GenerateDataKey*.
 *
 * This is the whole of FIX 1. CDK's default key policy is
 * `Allow kms:* to arn:aws:iam::<account>:root`, which does not mean "only the
 * account" — it means "authorization for this key is delegated to IAM". In a
 * shared AWS account that hands the token vault to every principal that holds
 * kms:Decrypt on `*`: an admin, a broad CI role belonging to the unrelated
 * workload, anyone's break-glass user. The claim in this file's header — that the
 * application role is the only principal the token-vault key trusts — is only
 * true once the root statement stops carrying the crypto verbs.
 *
 * kms:PutKeyPolicy (inside kms:Put*) is kept on purpose: KMS refuses a policy
 * that could lock the account out of changing it, so removing it would make the
 * key undeployable rather than safer.
 *
 * kms:Create* is NOT used, and that is the one deviation from the conventional
 * AWS "key administrator" block. kms:Create* covers kms:CreateGrant, and a grant
 * is precisely how an administrator turns administration into decryption. The
 * only Create action a key policy actually governs for an existing key besides
 * that one is CreateAlias, so CreateAlias is named directly, and the CreateGrant
 * that RDS legitimately needs at deploy time is granted below to the NAMED
 * deployment principal, through kms:ViaService.
 */
const KEY_ADMINISTRATION_ACTIONS = [
  "kms:CreateAlias",
  "kms:Describe*",
  "kms:Enable*",
  "kms:List*",
  "kms:Put*",
  "kms:Update*",
  "kms:Revoke*",
  "kms:Disable*",
  "kms:Get*",
  "kms:Delete*",
  "kms:ScheduleKeyDeletion",
  "kms:CancelKeyDeletion",
  "kms:TagResource",
  "kms:UntagResource",
];

/** Reading a secret's value, in every form Secrets Manager offers for it. */
const SECRET_READ_ACTIONS = ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"];

export class SecurityStack extends XaviourStack {
  /** Wraps the per-account data keys. Losing it loses every stored token. */
  readonly tokenVaultKey: kms.Key;
  /** RDS storage, Secrets Manager, CloudWatch log groups. */
  readonly dataKey: kms.Key;
  /**
   * The SAME key as `dataKey`, as a handle whose policy cannot be appended to.
   * Anything that takes an `encryptionKey` prop must be given this one — see
   * policyLockedHandleTo() for the reason, which is not stylistic.
   */
  readonly dataKeyHandle: kms.IKey;
  /** Non-database application configuration; values are written out of band, never by CDK. */
  readonly appSecret: sm.Secret;
  /** The NOBYPASSRLS application login. Populated out of band after the first migration. */
  readonly dbRuntimeSecret: sm.Secret;
  /** Assumed by the running application tasks. The only principal the token-vault key trusts. */
  readonly appTaskRole: iam.Role;
  /** Assumed by one-off schema-migration tasks. Owns the schema, never sees a token. */
  readonly migrationTaskRole: iam.Role;
  /** TEMPORARY (invitedEmailsMigration): reads the runtime secret, writes the allowlist parameter. */
  readonly allowlistMigrationRole?: iam.Role;
  /** ARN of the SSM parameter holding the Early Access allowlist. */
  readonly invitedEmailsParamArn: string;

  constructor(scope: Construct, id: string, props: SecurityStackProps) {
    super(scope, id, props);
    const env = props.environment;
    const name = (kind: string, qualifier?: string) => resourceName(env.envName, kind, qualifier);

    // The MASTER database secret is created by the data stack. Referencing it by
    // its known name (the 6-character suffix is the wildcard) keeps the
    // dependency one-directional: data depends on security, never the reverse.
    const dbMasterSecretArn = this.formatArn({
      service: "secretsmanager",
      resource: "secret",
      resourceName: `${dbMasterSecretName(env.envName)}-*`,
      arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
    });

    // ── identities ──

    /**
     * Who may assume the two task roles, and from WHERE.
     *
     * aws:SourceAccount alone was the gap. It says "a task in this account",
     * and the unrelated workload that shares this account runs ECS in it — so a
     * principal able to RegisterTaskDefinition and RunTask over there, holding
     * iam:PassRole for a Xaviour role, could start a task in THEIR cluster that
     * assumes the Xaviour application role and decrypts the token vault. Nothing
     * about that is exotic; it is one API call with permissions a broad CI role
     * routinely has.
     *
     * aws:SourceArn pins the trust to tasks in the Xaviour cluster. The ARN is
     * built from config rather than from the cluster object because the cluster
     * lives in the compute stack — see ecsClusterTaskArn() for why that matters.
     */
    const ecsTasksPrincipal = new iam.ServicePrincipal("ecs-tasks.amazonaws.com", {
      conditions: {
        StringEquals: { "aws:SourceAccount": this.account },
        ArnLike: { "aws:SourceArn": ecsClusterTaskArn(env.envName, this.region, this.account, this.partition) },
      },
    });

    /**
     * AWS LIMITATION, verified live 2026-08-26: RunTask's authorization-time
     * AssumeRole does NOT present a cluster-scoped SourceArn, so the cluster
     * pin above hard-fails every STANDALONE task (AWS docs say to use a
     * wildcard for ECS resources). The migration role runs ONLY as one-off
     * RunTask, so it gets the widest supported pin: this account, this region,
     * ECS tasks only. The compensating control against the co-tenant's ECS is
     * iam:PassRole — nothing in the co-tenant workload may pass Xaviour roles.
     * The app role keeps the cluster pin: its tasks are service-managed.
     */
    const ecsTasksRegionPrincipal = new iam.ServicePrincipal("ecs-tasks.amazonaws.com", {
      conditions: {
        StringEquals: { "aws:SourceAccount": this.account },
        ArnLike: { "aws:SourceArn": `arn:${this.partition}:ecs:${this.region}:${this.account}:*` },
      },
    });

    // Verified live 2026-08-26: SERVICE-managed tasks fail the cluster pin at
    // launch authorization exactly like RunTask does — the cluster-scoped
    // SourceArn is not satisfiable for either. Both roles carry the widest
    // SUPPORTED pin; iam:PassRole is the boundary against the co-tenant's ECS.
    this.appTaskRole = new iam.Role(this, "AppTaskRole", {
      roleName: name("app", "task"),
      assumedBy: ecsTasksRegionPrincipal,
      description: "Xaviour application tasks: token vault, runtime secrets, Bedrock, SES",
    });

    this.migrationTaskRole = new iam.Role(this, "MigrationTaskRole", {
      roleName: name("db", "migration-task"),
      assumedBy: ecsTasksRegionPrincipal,
      description: "Xaviour schema migrations: the owning database credential only",
    });

    // TEMPORARY one-off migration identity (context flag). Created HERE, with
    // the other task roles, because the data key's policy NAMES its principals
    // and is written before the grants below — a role added later would be
    // denied by the key even with a correct identity policy.
    if (props.invitedEmailsMigration) {
      this.allowlistMigrationRole = new iam.Role(this, "AllowlistMigrationRole", {
        roleName: name("allowlist", "migration-task"),
        assumedBy: ecsTasksRegionPrincipal,
        description: "TEMPORARY: one-off invited_emails migration (runtime secret to SSM parameter)",
      });
    }

    // ── token-vault CMK ──

    /**
     * Every use of this key must carry purpose=xaviour-token-vault AND an
     * accountRef that is shaped like a UUID. Three consequences worth stating:
     *
     *   - the key cannot be used for anything except the token vault, even by a
     *     principal that holds it;
     *   - a ciphertext written for connected account A cannot be decrypted while
     *     claiming account B, because the context is authenticated as part of the
     *     ciphertext. Isolation is enforced by KMS, not only by the application;
     *   - ENCRYPTION CONTEXT IS WRITTEN TO CLOUDTRAIL IN CLEARTEXT, so the value
     *     must be an opaque internal identifier. The UUID pattern is what makes
     *     that a control rather than a convention: a Google email address
     *     contains an "@" and a Google `sub` is 21 digits with no dashes, and
     *     KMS rejects both before they can reach an audit log.
     */
    const tokenVaultConditions: Record<string, Record<string, string | string[]>> = {
      StringEquals: { [`kms:EncryptionContext:${TOKEN_VAULT_PURPOSE_CONTEXT_KEY}`]: TOKEN_VAULT_PURPOSE },
      StringLike: { [`kms:EncryptionContext:${TOKEN_VAULT_ACCOUNT_REF_CONTEXT_KEY}`]: TOKEN_VAULT_ACCOUNT_REF_PATTERN },
    };
    const tokenVaultActions = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"];

    this.tokenVaultKey = new kms.Key(this, "TokenVaultKey", {
      alias: kmsAlias(env.envName, "token-vault"),
      description: "Xaviour token vault: wraps per-connected-account data keys",
      enableKeyRotation: true,
      // 30 days of grace if it is ever scheduled for deletion by mistake.
      pendingWindow: cdk.Duration.days(30),
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      /**
       * The whole policy, written out. Two statements, and the account root is in
       * exactly one of them — as an administrator that cannot read a token.
       *
       * Nothing else needs cryptographic use of this key: CloudFormation creates
       * it and never encrypts with it, and no AWS service holds ciphertext under
       * it. It is the one key in this app that can be, and therefore is,
       * single-principal.
       */
      policy: new iam.PolicyDocument({
        statements: [
          this.keyAdministrationStatement(),
          new iam.PolicyStatement({
            sid: "AppTaskRoleTokenVaultUseOnly",
            principals: [this.appTaskRole],
            actions: tokenVaultActions,
            resources: ["*"], // A key policy's resource is always the key it is attached to.
            conditions: tokenVaultConditions,
          }),
        ],
      }),
    });

    // The same conditions on the identity side, so neither policy alone is enough.
    this.appTaskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "TokenVaultKeyUse",
        actions: tokenVaultActions,
        resources: [this.tokenVaultKey.keyArn],
        conditions: tokenVaultConditions,
      }),
    );

    // ── data CMK ──

    /**
     * The data key has a much wider job than the token vault — RDS storage,
     * three secrets, several log groups — so its policy is longer. It still names
     * every principal, and the root statement still cannot decrypt.
     *
     * Four statements:
     *   1. root, administration only (the shared list above);
     *   2. CloudWatch Logs, as a service principal, pinned by encryption context
     *      to log groups in this account and region;
     *   3. the two Xaviour task roles, DECRYPT ONLY and only through Secrets
     *      Manager — this is what replaces the root delegation the application
     *      relied on to read its own credentials;
     *   4. the named deployment principal, if one was supplied, for the actions
     *      CloudFormation genuinely performs at create time, and only through
     *      Secrets Manager and RDS.
     */
    const viaSecretsManager = `secretsmanager.${this.region}.amazonaws.com`;
    const viaRds = `rds.${this.region}.amazonaws.com`;

    this.dataKey = new kms.Key(this, "DataKey", {
      alias: kmsAlias(env.envName, "data"),
      description: "Xaviour RDS storage, Secrets Manager, log groups",
      enableKeyRotation: true,
      pendingWindow: cdk.Duration.days(30),
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      policy: new iam.PolicyDocument({
        statements: [
          this.keyAdministrationStatement(),

          // CloudWatch Logs encrypts with a CMK only if the log group's own ARN
          // appears in the encryption context, which scopes this to our log groups.
          new iam.PolicyStatement({
            sid: "CloudWatchLogsUse",
            principals: [new iam.ServicePrincipal(`logs.${this.region}.amazonaws.com`)],
            actions: ["kms:Encrypt*", "kms:Decrypt*", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:Describe*"],
            resources: ["*"],
            conditions: {
              ArnLike: {
                "kms:EncryptionContext:aws:logs:arn": this.formatArn({
                  service: "logs",
                  resource: "log-group",
                  resourceName: "*",
                  arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
                }),
              },
            },
          }),

          // Decrypt only, and only when Secrets Manager is the one asking on the
          // role's behalf. Neither role can use this key directly, and WHICH
          // secret each may read is decided by the secret resource policies below.
          new iam.PolicyStatement({
            sid: "XaviourTaskRolesReadSecretsOnly",
            principals: [this.appTaskRole, this.migrationTaskRole, ...(this.allowlistMigrationRole ? [this.allowlistMigrationRole] : [])],
            actions: ["kms:Decrypt", "kms:DescribeKey"],
            resources: ["*"],
            conditions: { StringEquals: { "kms:ViaService": viaSecretsManager } },
          }),

          /**
           * The founder SEEDS secret values out of band (the design forbids CDK
           * or the app writing them). PutSecretValue on a CMK-encrypted secret
           * needs GenerateDataKey — and only that: Decrypt is deliberately
           * absent, so the seeding identity can write values it can never read
           * back, and only through Secrets Manager.
           */
          new iam.PolicyStatement({
            sid: "FounderSeedsSecretValuesWriteOnly",
            principals: [new iam.ArnPrincipal(`arn:aws:iam::${this.account}:user/xaviour`)],
            actions: ["kms:GenerateDataKey"],
            resources: ["*"],
            conditions: { StringEquals: { "kms:ViaService": viaSecretsManager } },
          }),

          ...(env.deploymentPrincipalArns.length > 0
            ? [
                new iam.PolicyStatement({
                  sid: "DeploymentPrincipalCreateEncryptedResources",
                  principals: env.deploymentPrincipalArns.map((arn) => new iam.ArnPrincipal(arn)),
                  // Creating a CMK-encrypted secret needs GenerateDataKey and
                  // Decrypt; creating an encrypted RDS instance needs CreateGrant,
                  // which is how RDS is then able to use the key for the volume.
                  actions: [
                    "kms:Encrypt",
                    "kms:Decrypt",
                    "kms:ReEncrypt*",
                    "kms:GenerateDataKey*",
                    "kms:CreateGrant",
                    "kms:DescribeKey",
                  ],
                  resources: ["*"],
                  // Two services, named. Direct kms:Decrypt by this principal is
                  // not granted, so a compromised deploy credential cannot read a
                  // ciphertext it did not fetch through one of them.
                  conditions: { StringEquals: { "kms:ViaService": [viaSecretsManager, viaRds] } },
                }),
              ]
            : []),
        ],
      }),
    });

    /**
     * FAIL CLOSED, LOUDLY. With no deployment principal named, this key refuses
     * the calls CloudFormation makes while creating the secrets and the encrypted
     * database — which is the correct outcome for a review synth and the wrong
     * surprise during a first deploy. The warning is raised only once a real
     * account id is in play, so offline review stays quiet.
     */
    if (env.deploymentPrincipalArns.length === 0 && this.account !== UNRESOLVED_ACCOUNT_ID) {
      cdk.Annotations.of(this).addWarningV2(
        "xaviour:no-deployment-principal",
        "No deployment principal was supplied, so the data CMK and the secret resource policies name only the " +
          "Xaviour task roles. CloudFormation will be refused when it creates the CMK-encrypted secrets and the " +
          "encrypted RDS instance. Pass -c deploymentPrincipalArn=<the IAM role or user running cdk deploy> " +
          "(comma-separated for more than one). This is deliberate: the alternative is delegating decryption of " +
          "the token vault and the database credentials to every identity in this shared account.",
      );
    }

    // ── secret placeholders ──

    // CDK generates a throwaway value so each resource exists; the real contents
    // are set with `aws secretsmanager put-secret-value` and never appear in
    // source, in the template, or in CloudFormation state.
    const placeholder = { secretStringTemplate: JSON.stringify({ managedOutOfBand: true }), generateStringKey: "placeholder" };

    this.dataKeyHandle = this.policyLockedHandleTo(this.dataKey, "DataKeyHandle");

    this.appSecret = new sm.Secret(this, "AppSecret", {
      secretName: appSecretName(env.envName),
      description: "Xaviour application configuration. Values are written out of band, never by CDK.",
      encryptionKey: this.dataKeyHandle,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      generateSecretString: placeholder,
    });

    /**
     * The application's own database login, kept separate from the master
     * credential the data stack generates. The proven local model is preserved:
     * RLS ENABLED and FORCED on every tenant table, this role NOBYPASSRLS with no
     * DDL rights, tenant context set per transaction. The migration role
     * intentionally owns the schema and bypasses RLS where migrations require it
     * — which is precisely why the application must never hold that credential.
     *
     * Created empty here because the role does not exist until the first
     * migration has run; the value is written out of band immediately after.
     */
    this.dbRuntimeSecret = new sm.Secret(this, "DbRuntimeSecret", {
      secretName: dbRuntimeSecretName(env.envName),
      description: "Xaviour application database login (NOBYPASSRLS). Written out of band after the first migration.",
      encryptionKey: this.dataKeyHandle,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      generateSecretString: placeholder,
    });

    // Secrets Manager decrypts with the CMK on the caller's behalf; ViaService
    // means this permission cannot be reused to decrypt anything else.
    // A factory, not a shared object: a PolicyStatement instance belongs to one
    // policy document, and reusing it across two roles couples them silently.
    const decryptViaSecretsManager = (): iam.PolicyStatement =>
      new iam.PolicyStatement({
        sid: "DecryptSecretsViaSecretsManager",
        actions: ["kms:Decrypt"],
        resources: [this.dataKey.keyArn],
        conditions: { StringEquals: { "kms:ViaService": `secretsmanager.${this.region}.amazonaws.com` } },
      });

    // ── Early Access allowlist: dedicated authorization configuration ──
    // /xaviour/<env>/invited_emails in SSM Parameter Store. The application
    // may READ exactly this parameter and nothing else in SSM; it can never
    // write it (or the runtime secret). Operators append through their own
    // narrowly scoped identity; the legacy `invited_emails` field inside the
    // runtime secret is ignored by the app until a controlled rotation drops it.
    this.invitedEmailsParamArn = this.formatArn({
      service: "ssm",
      resource: "parameter",
      resourceName: invitedEmailsParamName(env.envName).replace(/^\//, ""),
      arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
    });
    this.appTaskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "ReadInvitedEmailsAllowlist",
        actions: ["ssm:GetParameter"],
        resources: [this.invitedEmailsParamArn],
      }),
    );

    // TEMPORARY one-off migration identity (context flag): read the runtime
    // secret, write the parameter — and NOTHING else. No PutSecretValue, no
    // KMS beyond the decrypt Secrets Manager needs, no database. It is also
    // the only extra principal ever admitted to the runtime secret's read
    // policy, and it leaves with the flag.
    const appSecretReaders = [this.appTaskRole.roleArn];
    if (this.allowlistMigrationRole) {
      this.allowlistMigrationRole.addToPrincipalPolicy(
        new iam.PolicyStatement({
          sid: "ReadRuntimeSecretForMigration",
          actions: ["secretsmanager:GetSecretValue"],
          resources: [this.appSecret.secretArn],
        }),
      );
      this.allowlistMigrationRole.addToPrincipalPolicy(decryptViaSecretsManager());
      this.allowlistMigrationRole.addToPrincipalPolicy(
        new iam.PolicyStatement({
          sid: "WriteInvitedEmailsAllowlist",
          actions: ["ssm:PutParameter"],
          resources: [this.invitedEmailsParamArn],
        }),
      );
      appSecretReaders.push(this.allowlistMigrationRole.roleArn);
    }

    // The app configuration secret is readable by the application role (and,
    // for exactly one flagged deploy, the allowlist migration role) and by
    // nothing else in this account. The DB migration role is NOT on that list:
    // it has no business in the application's configuration.
    this.denySecretReadsFromOutside(this.appSecret, "AppSecretPolicy", appSecretReaders);
    // The RUNTIME DB LOGIN is different: the migration role CREATES that login
    // (Phase 5 migrations align the xaviour_app password with this secret), so
    // both roles may read it — still nobody else.
    this.denySecretReadsFromOutside(this.dbRuntimeSecret, "DbRuntimeSecretPolicy", [
      this.appTaskRole.roleArn,
      this.migrationTaskRole.roleArn,
    ]);

    // ── data-plane grants ──

    // Named resources only. The application can read its own configuration and
    // its own NOBYPASSRLS login — and specifically NOT the master credential,
    // which is the whole reason the two secrets are separate.
    this.appTaskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "ReadRuntimeSecrets",
        actions: ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"],
        resources: [this.appSecret.secretArn, this.dbRuntimeSecret.secretArn],
      }),
    );

    // The OpenAI credential (transcription only). Written out of band like the
    // other runtime secrets, so it is ADOPTED here rather than created — CDK
    // must never own a secret VALUE.
    const openAiSecret = sm.Secret.fromSecretNameV2(
      this,
      "OpenAiSecret",
      openAiSecretName(env.envName),
    );
    this.appTaskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "ReadOpenAiSecret",
        actions: ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"],
        // `fromSecretNameV2` yields an ARN without the 6-character suffix, so
        // the wildcard matches THIS secret and its recreations — and nothing
        // else, because the name is fully qualified.
        resources: [`${openAiSecret.secretArn}-??????`, openAiSecret.secretArn],
      }),
    );
    this.appTaskRole.addToPrincipalPolicy(decryptViaSecretsManager());

    /**
     * Bedrock, scoped to a vendor-and-family ARN prefix inside this region.
     *
     * Cross-region inference profiles are deliberately NOT granted: they route
     * inference to other regions, which is exactly what the eu-west-1-only rule
     * exists to prevent. Pin exact model ids here once the model choice is locked.
     */
    this.appTaskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "InvokeApprovedBedrockModels",
        actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
        resources: env.bedrockModelIdPatterns.map((modelId) =>
          this.formatArn({ service: "bedrock", account: "", resource: "foundation-model", resourceName: modelId }),
        ),
      }),
    );

    // The verified SES domain identity already exists in this account and region;
    // it is referenced as an ARN and never created or modified here.
    this.appTaskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "SendFromVerifiedDomainOnly",
        actions: ["ses:SendEmail", "ses:SendRawEmail"],
        resources: [
          this.formatArn({ service: "ses", resource: "identity", resourceName: env.assets.sesIdentityDomain }),
        ],
      }),
    );

    // The migration role gets the owning database credential and nothing else. It
    // has no path to the token vault, so a compromised migration image cannot
    // read tokens — and no path to Bedrock or the application secret.
    this.migrationTaskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "ReadDatabaseOwnerCredentials",
        actions: ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"],
        // Master (to run migrations) AND the runtime login it creates (to set
        // that login's password to the seeded value). Never the app config.
        resources: [dbMasterSecretArn, this.dbRuntimeSecret.secretArn],
      }),
    );
    this.migrationTaskRole.addToPrincipalPolicy(decryptViaSecretsManager());
  }

  /**
   * The account root, as a key ADMINISTRATOR. Shared by both keys because the
   * distinction that matters — administer versus use — is identical on both, and
   * two copies of a list like this drift.
   *
   * A factory rather than a constant: a PolicyStatement instance belongs to one
   * policy document, so handing the same object to two keys couples them.
   */
  private keyAdministrationStatement(): iam.PolicyStatement {
    return new iam.PolicyStatement({
      sid: "RootKeyAdministrationOnly",
      principals: [new iam.AccountRootPrincipal()],
      actions: KEY_ADMINISTRATION_ACTIONS,
      resources: ["*"],
    });
  }

  /**
   * A read-only HANDLE to a key this stack owns.
   *
   * WHY THIS EXISTS, and it is not style: `new sm.Secret({ encryptionKey })` calls
   * `grantEncryptDecrypt()` on the key with the ACCOUNT ROOT as the principal
   * (scoped by kms:ViaService), and `grant(… CreateGrant, DescribeKey)` on top.
   * Those land as `Allow arn:aws:iam::<account>:root` statements appended to the
   * key policy — quietly putting back a chunk of the very delegation this stack
   * spent its key policies removing, on the key that protects the database, the
   * database credentials and the application secret.
   *
   * An imported handle carries the same ARN and no policy object, so CDK's
   * convenience grant becomes a silent no-op (KeyBase.addToResourcePolicy
   * no-ops when there is no policy to add to). The key policy then says exactly
   * what this file says it says, and the principals that genuinely need Secrets
   * Manager decryption are named there by hand.
   *
   * The cost is real and worth stating: any future `grant…()` call against this
   * handle will also do nothing to the key policy. That is why every consumer of
   * the data key is granted explicitly above.
   */
  private policyLockedHandleTo(key: kms.Key, id: string): kms.IKey {
    return kms.Key.fromKeyArn(this, id, key.keyArn);
  }

  /**
   * Attach a resource policy that DENIES reading a secret's value to every
   * principal outside `allowedArns`.
   *
   * WHY A DENY, when this project's rule is explicit least privilege rather than
   * broad-allow-plus-Deny: Secrets Manager resource policies are ADDITIVE. A
   * resource policy that allows only the Xaviour roles does not stop anything —
   * a co-tenant principal whose IAM policy says `secretsmanager:GetSecretValue`
   * on `*` is still allowed, because either policy alone suffices in the same
   * account. Deny is the only mechanism in IAM that subtracts, so it is the only
   * mechanism that can exclude an identity-policy holder we do not own. That is
   * an argument about how IAM evaluates, not a change of preference: the ALLOW
   * side of every one of these secrets is still the narrow, named identity policy.
   *
   * BlockPublicPolicy is set through the L1 because the L2 `ResourcePolicy` does
   * not expose it; it makes Secrets Manager itself refuse a future policy that
   * would open the secret to everyone.
   */
  private denySecretReadsFromOutside(secret: sm.ISecret, id: string, allowedArns: string[]): void {
    const policy = new sm.ResourcePolicy(this, id, { secret });
    policy.document.addStatements(
      new iam.PolicyStatement({
        sid: "DenyReadsFromPrincipalsOutsideXaviour",
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: SECRET_READ_ACTIONS,
        resources: ["*"], // A secret resource policy's resource is the secret it is attached to.
        conditions: {
          // aws:PrincipalArn on an assumed-role call is the ROLE's ARN, not the
          // session's, so this compares the identity rather than the session.
          StringNotEquals: {
            "aws:PrincipalArn": [...allowedArns, ...this.platformEnvironment.deploymentPrincipalArns],
          },
        },
      }),
    );
    (policy.node.defaultChild as sm.CfnResourcePolicy).blockPublicPolicy = true;
  }
}
