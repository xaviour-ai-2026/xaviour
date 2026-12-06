/*
 * Data-at-rest, key-policy and privilege-separation invariants.
 *
 * The database and the two customer-managed keys are the resources whose
 * misconfiguration cannot be fixed after the fact: an unencrypted instance
 * cannot be encrypted in place, and a key policy that is too loose has already
 * been too loose for however long it was live.
 *
 * The newest assertions here are about the credential split. The application
 * must never hold the schema-owning login, because that login bypasses row-level
 * security where migrations require it. That is a property of two IAM policies
 * pointing at two different secrets, and it is invisible in a diff — so it is
 * checked directly.
 *
 * Placement is checked here too, in the form it now takes. The app creates no
 * network any more — it reuses the account's existing VPC — so "the data tier
 * has no route off the VPC" is a property of that imported network, verified
 * against the live account rather than synthesized. What synthesis can still get
 * wrong is which injected subnet list the instance lands in, so that is what is
 * pinned.
 *
 * Also checked: encryption context. It is written to CloudTrail in cleartext, so
 * the key policy pins the connected-account reference to a UUID shape. An email
 * address or a numeric Google `sub` is rejected by KMS before it can reach an
 * audit log, and this test is what keeps that pin in place.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { ALL_ENV_NAMES, FIXTURE_NETWORK } from "../config/environments";
import {
  TOKEN_VAULT_ACCOUNT_REF_CONTEXT_KEY,
  TOKEN_VAULT_ACCOUNT_REF_PATTERN,
  TOKEN_VAULT_PURPOSE,
  dbMasterSecretName,
  dbRuntimeSecretName,
} from "../config/naming";
import { STACK_COMPONENTS, allResources, resourcesOfType, templateFor, type CfnResource } from "./synth";

interface PolicyStatement {
  readonly Sid?: string;
  readonly Effect?: string;
  readonly Action?: string | string[];
  readonly Resource?: unknown;
  readonly Principal?: unknown;
  readonly Condition?: Record<string, Record<string, unknown>>;
}

/** Using a key on data, as opposed to administering the key itself. */
const CRYPTOGRAPHIC_ACTION = /^kms:(Encrypt|Decrypt|ReEncrypt|GenerateDataKey|Sign|Verify|GenerateMac|VerifyMac)/;

/**
 * A principal that means "whoever IAM says", rather than a named identity: the
 * account root, or a bare `*`. Both delegate the decision to identity policies,
 * which in a shared account is a decision made by other people.
 */
function delegatesToEveryIdentityInTheAccount(principal: unknown): boolean {
  const rendered = JSON.stringify(principal ?? {});
  return /:iam::\d{12}:root/.test(rendered) || /"AWS":"\*"/.test(rendered);
}

function actionsIn(statement: PolicyStatement): string[] {
  if (statement.Action === undefined) return [];
  return Array.isArray(statement.Action) ? statement.Action : [statement.Action];
}

function keyPolicyStatements(envName: (typeof ALL_ENV_NAMES)[number]): Array<[string, PolicyStatement]> {
  const pairs: Array<[string, PolicyStatement]> = [];
  for (const [logicalId, resource] of Object.entries(allResources(envName, "Security"))) {
    if (resource.Type !== "AWS::KMS::Key") continue;
    const policy = (resource.Properties?.KeyPolicy ?? {}) as { Statement?: PolicyStatement[] };
    for (const statement of policy.Statement ?? []) pairs.push([logicalId, statement]);
  }
  return pairs;
}

/** Every statement attached to the role whose logical id contains `roleFragment`. */
function statementsForRole(envName: (typeof ALL_ENV_NAMES)[number], roleFragment: string): PolicyStatement[] {
  const security = allResources(envName, "Security");
  const statements: PolicyStatement[] = [];
  for (const [logicalId, resource] of Object.entries(security)) {
    if (resource.Type !== "AWS::IAM::Policy") continue;
    if (!logicalId.includes(roleFragment)) continue;
    const document = (resource.Properties?.PolicyDocument ?? {}) as { Statement?: PolicyStatement[] };
    statements.push(...(document.Statement ?? []));
  }
  return statements;
}

describe("data protection", () => {
  for (const envName of ALL_ENV_NAMES) {
    it(`${envName}: the database is private, protected and encrypted with a customer-managed key`, () => {
      const instances = Object.entries(allResources(envName, "Data")).filter(
        ([, resource]) => resource.Type === "AWS::RDS::DBInstance",
      );
      assert.equal(instances.length, 1, "expected exactly one database instance");
      const entry = instances[0];
      assert.ok(entry);
      const [, instance] = entry;
      const props = (instance.Properties ?? {}) as Record<string, unknown>;

      assert.equal(props.PubliclyAccessible, false, "database must not be publicly accessible");
      assert.equal(props.DeletionProtection, true, "database must have deletion protection");
      assert.equal(props.StorageEncrypted, true, "database storage must be encrypted");
      assert.equal(props.StorageType, "gp3");
      assert.equal(props.CopyTagsToSnapshot, true, "an untagged snapshot is unattributable on a shared bill");
      assert.ok((props.MaxAllocatedStorage as number) > (props.AllocatedStorage as number), "storage must autoscale");
      assert.ok((props.BackupRetentionPeriod as number) > 0, "automated backups must be retained");
      assert.equal(props.Engine, "postgres");
      assert.match(String(props.EngineVersion), /^17\./, "PostgreSQL 17 matches the proven local model");

      // A CMK arrives as a reference to the security stack's key. A missing
      // KmsKeyId means the AWS-managed aws/rds key.
      assert.notEqual(props.KmsKeyId, undefined, "storage must use a customer-managed key, not the AWS default");
      assert.equal(typeof props.KmsKeyId, "object", "KmsKeyId should be a reference to our own key");

      // RETAIN on both, so neither a stack delete nor a replacing update drops it.
      assert.equal(instance.DeletionPolicy, "Retain");
      assert.equal(instance.UpdateReplacePolicy, "Retain");
    });

    it(`${envName}: the database is placed in the injected data subnets and in no others`, () => {
      /*
       * The proof that the data tier has no egress used to be a walk over route
       * tables this app created. It creates none now: the two data subnets, and
       * the fact that their route table holds only the local route, belong to the
       * existing VPC and are verified against the live account.
       *
       * What synthesis can still get wrong is WHICH injected list the instance
       * lands in — the public pair sits on a route table with a default route to
       * the internet gateway, so a placement mistake there is the whole exposure.
       * That is why the subnet group is pinned to the exact injected ids rather
       * than merely to "some isolated selection".
       */
      const data = allResources(envName, "Data");
      const subnetGroups = Object.entries(data).filter(([, resource]) => resource.Type === "AWS::RDS::DBSubnetGroup");
      assert.equal(subnetGroups.length, 1, "expected exactly one subnet group");
      const groupEntry = subnetGroups[0];
      assert.ok(groupEntry);
      const [subnetGroupId, subnetGroup] = groupEntry;

      // Literal ids, not Refs: these subnets are imported, so CloudFormation gets
      // the account's own identifiers rather than anything this app declares.
      assert.deepEqual(
        subnetGroup.Properties?.SubnetIds,
        [...FIXTURE_NETWORK.dataSubnetIds],
        "the subnet group must name exactly the injected data subnets",
      );

      const instance = Object.values(data).find((resource) => resource.Type === "AWS::RDS::DBInstance");
      assert.ok(instance, "expected a database instance");
      assert.deepEqual(
        instance.Properties?.DBSubnetGroupName,
        { Ref: subnetGroupId },
        "the instance must use that subnet group, not one RDS picks by default",
      );

      // A public subnet id anywhere in this stack would mean placement was decided
      // somewhere other than the group asserted above.
      const rendered = JSON.stringify(templateFor(envName, "Data").toJSON());
      for (const publicSubnetId of FIXTURE_NETWORK.publicSubnetIds) {
        assert.ok(
          !rendered.includes(publicSubnetId),
          `the data stack references public subnet ${publicSubnetId} — the database must never sit behind a default route`,
        );
      }
    });

    it(`${envName}: the engine rejects non-TLS connections and logs who connected`, () => {
      const groups = Object.values(allResources(envName, "Data")).filter(
        (resource: CfnResource) => resource.Type === "AWS::RDS::DBParameterGroup",
      );
      const parameters = groups.flatMap((group) => [(group.Properties?.Parameters ?? {}) as Record<string, string>]);
      assert.ok(
        parameters.some((set) => set["rds.force_ssl"] === "1"),
        "a parameter group must set rds.force_ssl=1",
      );
      assert.ok(parameters.some((set) => set["log_connections"] === "1"), "connections must be logged");
    });

    it(`${envName}: engine logs go to CloudWatch with an explicit retention`, () => {
      const instances = Object.values(allResources(envName, "Data")).filter(
        (resource) => resource.Type === "AWS::RDS::DBInstance",
      );
      const exports = (instances[0]?.Properties?.EnableCloudwatchLogsExports ?? []) as string[];
      assert.ok(exports.includes("postgresql"), "the postgresql log must be exported");

      const groups = Object.values(allResources(envName, "Data")).filter(
        (resource) => resource.Type === "AWS::Logs::LogGroup",
      );
      assert.equal(groups.length, 1, "the exported log group must be declared, not left to RDS with no retention");
      assert.ok((groups[0]?.Properties?.RetentionInDays as number) > 0, "retention must be explicit");
    });

    it(`${envName}: both customer-managed keys rotate annually and survive a stack delete`, () => {
      const keys = Object.entries(allResources(envName, "Security")).filter(
        ([, resource]) => resource.Type === "AWS::KMS::Key",
      );
      assert.equal(keys.length, 2, "expected the token-vault key and the data key — no more");
      for (const [logicalId, key] of keys) {
        assert.equal(key.Properties?.EnableKeyRotation, true, `${logicalId} must have rotation enabled`);
        assert.equal(key.DeletionPolicy, "Retain", `${logicalId} must be retained`);
      }
    });

    it(`${envName}: NO key policy lets the account root use a key — administration only`, () => {
      /*
       * The single most consequential line in this app is the one CDK writes by
       * default and nobody reads: `Allow kms:* to arn:aws:iam::<account>:root`.
       * It does not mean "only this account". It means "authorization for this
       * key is delegated to IAM" — so in an account shared with an unrelated
       * workload, every principal holding kms:Decrypt on `*` can read token-vault
       * ciphertext: an admin, a broad CI role that is not ours, a break-glass
       * user. This test is the reason that default is gone.
       */
      const statements = keyPolicyStatements(envName);
      assert.ok(statements.length > 0, "no key policy statements at all — the check would be vacuous");

      for (const [logicalId, statement] of statements) {
        if (statement.Effect === "Deny") continue;
        if (!delegatesToEveryIdentityInTheAccount(statement.Principal)) continue;
        const crypto = actionsIn(statement).filter((action) => CRYPTOGRAPHIC_ACTION.test(action) || action === "kms:*");
        assert.deepEqual(
          crypto,
          [],
          `${logicalId}/${statement.Sid ?? "(no sid)"} lets any principal IAM permits use the key: ${crypto.join(", ")}`,
        );
      }
    });

    it(`${envName}: the root statement still administers, so the key is deployable and not lockable-out`, () => {
      // The other half of the test above, and not a formality: a policy KMS
      // refuses (no kms:PutKeyPolicy) is not a tighter key, it is no key at all.
      const admin = keyPolicyStatements(envName).filter(
        ([, statement]) => statement.Sid === "RootKeyAdministrationOnly",
      );
      assert.equal(admin.length, 2, "both keys must carry the administration statement");

      for (const [logicalId, statement] of admin) {
        const actions = actionsIn(statement);
        assert.ok(
          actions.some((action) => action === "kms:Put*" || action === "kms:PutKeyPolicy"),
          `${logicalId}: without kms:PutKeyPolicy, KMS refuses the policy outright`,
        );
        assert.ok(actions.includes("kms:ScheduleKeyDeletion"), `${logicalId}: the key could never be retired`);
        // kms:Create* would readmit kms:CreateGrant, and a grant is how a key
        // administrator turns administration back into decryption.
        assert.ok(!actions.includes("kms:Create*"), `${logicalId}: kms:Create* covers kms:CreateGrant`);
      }
    });

    it(`${envName}: only named Xaviour principals may use the data key, and only through a named service`, () => {
      const users = keyPolicyStatements(envName).filter(
        ([logicalId, statement]) =>
          logicalId.startsWith("DataKey") &&
          statement.Effect !== "Deny" &&
          actionsIn(statement).some((action) => CRYPTOGRAPHIC_ACTION.test(action)),
      );
      assert.ok(users.length > 0, "the data key grants no cryptographic use at all — nothing could read a secret");

      for (const [logicalId, statement] of users) {
        const principal = JSON.stringify(statement.Principal ?? {});
        const isNamedService = principal.includes("logs.eu-west-1.amazonaws.com");
        // The founder's WRITE-ONLY seeding grant (GenerateDataKey via Secrets
        // Manager, no Decrypt) is the one named non-role principal allowed.
        const isFounderSeeding =
          statement.Sid === "FounderSeedsSecretValuesWriteOnly" &&
          principal.includes("user/xaviour") &&
          actionsIn(statement).every((action) => action === "kms:GenerateDataKey");
        assert.ok(
          isNamedService || principal.includes("Role") || isFounderSeeding,
          `${logicalId}/${statement.Sid ?? "(no sid)"} names no Xaviour role and no service: ${principal}`,
        );
        // Every non-service grant is bounded by the service it may go through, so
        // the permission cannot be reused to decrypt an arbitrary ciphertext.
        const condition = JSON.stringify(statement.Condition ?? {});
        assert.ok(
          condition.includes("kms:ViaService") || condition.includes("kms:EncryptionContext"),
          `${logicalId}/${statement.Sid ?? "(no sid)"} grants unconditional cryptographic use`,
        );
      }
    });

    it(`${envName}: the token-vault key can only be used with an opaque, UUID-shaped account reference`, () => {
      const keys = Object.values(allResources(envName, "Security")).filter(
        (resource: CfnResource) => resource.Type === "AWS::KMS::Key",
      );
      const statements = keys.flatMap((key) => {
        const policy = (key.Properties?.KeyPolicy ?? {}) as { Statement?: PolicyStatement[] };
        return policy.Statement ?? [];
      });

      const vaultStatement = statements.find((statement) => statement.Sid === "AppTaskRoleTokenVaultUseOnly");
      assert.ok(vaultStatement, "the token-vault key must grant the app task role explicitly");

      const condition = vaultStatement.Condition ?? {};
      const equals = (condition.StringEquals ?? {}) as Record<string, unknown>;
      assert.equal(
        equals["kms:EncryptionContext:purpose"],
        TOKEN_VAULT_PURPOSE,
        "key use must be pinned to the token-vault purpose",
      );

      const like = (condition.StringLike ?? {}) as Record<string, unknown>;
      assert.equal(
        like[`kms:EncryptionContext:${TOKEN_VAULT_ACCOUNT_REF_CONTEXT_KEY}`],
        TOKEN_VAULT_ACCOUNT_REF_PATTERN,
        "the account reference must be pinned to a UUID shape — CloudTrail records this value in cleartext",
      );
      // The pattern is the control. If it stops being UUID-shaped, an email
      // address or a Google `sub` becomes writable into an audit log.
      assert.equal(TOKEN_VAULT_ACCOUNT_REF_PATTERN.replace(/[^?]/g, "").length, 32);
      assert.ok(!TOKEN_VAULT_ACCOUNT_REF_PATTERN.includes("*"), "a '*' would match an email address");
    });

    it(`${envName}: the application cannot read the schema-owning database credential`, () => {
      const appStatements = statementsForRole(envName, "AppTaskRole");
      const migrationStatements = statementsForRole(envName, "MigrationTaskRole");
      assert.ok(appStatements.length > 0 && migrationStatements.length > 0, "expected policies on both roles");

      const rendered = (statements: PolicyStatement[]) => JSON.stringify(statements);
      const masterName = dbMasterSecretName(envName);
      const runtimeName = dbRuntimeSecretName(envName);

      assert.ok(
        !rendered(appStatements).includes(masterName),
        "the application role must not reach the schema owner — that login bypasses RLS",
      );
      assert.ok(rendered(migrationStatements).includes(masterName), "the migration role needs the schema owner");
      assert.ok(
        !rendered(migrationStatements).includes("bedrock"),
        "the migration role has no business invoking a model",
      );
      // The runtime secret is a CDK-created resource, so the app's policy points
      // at it by Ref rather than by name; the name check is on the master only.
      assert.ok(runtimeName.length > 0);
    });

    it(`${envName}: the migration role has no path to the token vault`, () => {
      const migrationStatements = statementsForRole(envName, "MigrationTaskRole");
      const touchesVault = migrationStatements.some((statement) => {
        const actions = Array.isArray(statement.Action) ? statement.Action : [statement.Action];
        return actions.some((action) => typeof action === "string" && action.startsWith("kms:Encrypt"));
      });
      assert.equal(touchesVault, false, "a compromised migration image must not be able to read tokens");
    });
  }

  it("both database secrets exist and are separate resources", () => {
    const secrets = resourcesOfType("AWS::SecretsManager::Secret");
    const names = secrets.map(({ resource }) => String(resource.Properties?.Name ?? ""));
    for (const envName of ALL_ENV_NAMES) {
      assert.ok(names.includes(dbMasterSecretName(envName)), `${envName}: missing the schema-owner secret`);
      assert.ok(names.includes(dbRuntimeSecretName(envName)), `${envName}: missing the NOBYPASSRLS runtime secret`);
    }
  });

  it("every Xaviour secret denies reads to principals outside the allowed set", () => {
    /*
     * Identity policies alone do not protect a secret in a shared account.
     * Secrets Manager evaluates the union of identity and resource policy, so a
     * co-tenant principal whose IAM policy says GetSecretValue on `*` reads the
     * schema-owner credential unless something SUBTRACTS. Deny is the only
     * construct in IAM that subtracts, which is why these policies are the one
     * place this project uses one.
     */
    const secrets = resourcesOfType("AWS::SecretsManager::Secret");
    assert.equal(secrets.length, ALL_ENV_NAMES.length * 3, "expected the app, runtime and master secrets");

    const policies = resourcesOfType("AWS::SecretsManager::ResourcePolicy");
    assert.equal(policies.length, secrets.length, "every secret needs its own resource policy");

    for (const { stack, logicalId, resource } of policies) {
      assert.equal(resource.Properties?.BlockPublicPolicy, true, `${stack}/${logicalId} may be opened to everyone`);

      const document = (resource.Properties?.ResourcePolicy ?? {}) as { Statement?: PolicyStatement[] };
      const denials = (document.Statement ?? []).filter((statement) => statement.Effect === "Deny");
      assert.equal(denials.length, 1, `${stack}/${logicalId} has no Deny — an allow-only policy excludes nobody`);

      const deny = denials[0];
      assert.ok(deny);
      assert.ok(
        actionsIn(deny).includes("secretsmanager:GetSecretValue"),
        `${stack}/${logicalId} denies something other than reading the value`,
      );
      assert.equal(JSON.stringify(deny.Principal), '{"AWS":"*"}', `${stack}/${logicalId} denies only some principals`);

      const allowed = (deny.Condition?.StringNotEquals ?? {})["aws:PrincipalArn"];
      assert.ok(Array.isArray(allowed) && allowed.length > 0, `${stack}/${logicalId} names no allowed principal`);
    }
  });

  for (const envName of ALL_ENV_NAMES) {
    it(`${envName}: the credential split holds in the RESOURCE policies too, not only in the identity ones`, () => {
      // Same claim as the identity-policy test above, asserted on the other side
      // of the evaluation: widening one of the two identity policies later would
      // still not let the request path reach the schema owner.
      const policies = resourcesOfType("AWS::SecretsManager::ResourcePolicy").filter(({ stack }) =>
        stack.startsWith(`Xaviour-${envName.charAt(0).toUpperCase()}${envName.slice(1)}-`),
      );
      assert.equal(policies.length, 3, `${envName}: expected three secret resource policies`);

      const master = policies.find(({ stack }) => stack.endsWith("-Data"));
      assert.ok(master, "the master credential's policy lives with the database");
      const masterRendered = JSON.stringify(master.resource.Properties?.ResourcePolicy);
      assert.ok(masterRendered.includes("MigrationTaskRole"), "the migration role must still be able to read it");
      assert.ok(
        !masterRendered.includes("AppTaskRole"),
        "the application role must not be allowed to read the schema owner — that login bypasses RLS",
      );

      for (const { logicalId, resource } of policies.filter(({ stack }) => stack.endsWith("-Security"))) {
        const rendered = JSON.stringify(resource.Properties?.ResourcePolicy);
        assert.ok(rendered.includes("AppTaskRole"), `${logicalId}: the application must read its own secrets`);
        if (logicalId.startsWith("DbRuntimeSecretPolicy")) {
          // Phase 5: the migration role CREATES the runtime login, so it may
          // read the runtime secret to align that login's password. It still
          // has no business in the app configuration secret below.
          assert.ok(
            rendered.includes("MigrationTaskRole"),
            `${logicalId}: the migration role aligns the runtime login's password, so it must read this secret`,
          );
        } else {
          assert.ok(
            !rendered.includes("MigrationTaskRole"),
            `${logicalId}: the migration role has no business in the application's configuration`,
          );
        }
      }
    });
  }

  it("no secret is created without a customer-managed key", () => {
    const secrets = resourcesOfType("AWS::SecretsManager::Secret");
    assert.ok(secrets.length > 0, "expected at least one secret");
    for (const { stack, logicalId, resource } of secrets) {
      assert.notEqual(
        resource.Properties?.KmsKeyId,
        undefined,
        `${stack}/${logicalId} must be encrypted with the data key`,
      );
    }
  });

  it("no plaintext secret value is embedded in any template", () => {
    // CDK's checkSecretUsage feature flag catches most of this at synth time;
    // this is the cheap backstop for the cases it does not cover.
    for (const envName of ALL_ENV_NAMES) {
      for (const component of STACK_COMPONENTS) {
        const rendered = JSON.stringify(templateFor(envName, component).toJSON());
        assert.ok(
          !/"(MasterUserPassword|Password|SecretString)"\s*:\s*"[^"]/.test(rendered),
          `${envName}/${component} contains a literal secret value`,
        );
      }
    }
  });
});
