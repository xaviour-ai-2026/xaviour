/*
 * The founder's exposure and data-at-rest requirements, PROVEN against the
 * synthesized CloudFormation.
 *
 * The sibling suites assert the shape of individual resources. This one follows
 * REFERENCES rather than trusting them, because shape is not identity:
 *
 *   - "the application accepts traffic from the load balancer" is satisfied by an
 *     ingress rule from any security group. Since Phase 4C the ALB's group is
 *     IMPORTED from the existing account rather than created here, so the peer is
 *     a literal sg-id — which is checked against the injected id, not merely
 *     checked for being a group.
 *   - "the database is encrypted with a customer-managed key" is satisfied by any
 *     KmsKeyId, including the token-vault key, whose policy exists to be tight
 *     around one principal. So the key is resolved and identified by its alias.
 *   - "the database sits in the isolated subnets" is satisfied by any subnet id
 *     now that the subnets are imported rather than created — there is no
 *     aws-cdk:subnet-name tag left to read. So the ids are compared against the
 *     data subnets the environment was actually given.
 *   - "database ingress comes from security groups" is satisfied by an ingress
 *     rule from ANY group, including a bastion someone adds later. So the sources
 *     are resolved and compared against the two approved groups exactly.
 *   - "every secret has a Deny resource policy" is satisfied by three policies and
 *     three secrets even if two policies are attached to the same secret. So each
 *     policy's SecretId is followed to the secret it actually protects.
 *
 * Every test asserts that the thing it inspects exists before inspecting it. A
 * security test that finds nothing to check is worse than no test: it is green.
 *
 * WHAT IS NO LONGER HERE, and why it was deleted rather than rewritten: Phase 4C
 * stops at the foundation. There is no ECS service, task definition, ALB,
 * listener or target group in this app — the connected product has no container
 * image yet — so the tests that asserted "the task has no public IP" and "only
 * the load balancer group accepts the internet" no longer have a subject. Their
 * replacements below assert the property that has taken over from them: the task
 * that Phase 5 adds will hold a routable IPv4 address, so the group it will run
 * in must have no CIDR ingress rule of any kind.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { ALL_ENV_NAMES, fixtureEnvironment, type EnvName } from "../config/environments";
import { dbMasterSecretName, kmsAlias, resourceName } from "../config/naming";
import { everyIngressRule, referencedLogicalId, securityGroupIdsByName, stackNameFor } from "./cfn";
import { allResources, resolveReference, type CfnResource } from "./synth";

const POSTGRES_PORT = 5432;

/** Every Secrets Manager secret in one environment, from both stacks that declare one. */
function secretsIn(envName: EnvName): Array<[string, CfnResource]> {
  return Object.entries(allResources(envName, "Security"))
    .concat(Object.entries(allResources(envName, "Data")))
    .filter(([, resource]) => resource.Type === "AWS::SecretsManager::Secret");
}

/**
 * The reused-network ids this environment was actually built from.
 *
 * Read from the loaded configuration rather than from FIXTURE_NETWORK directly,
 * so a change that stopped passing the injected network through to the stacks
 * would fail here instead of being compared against a constant that agrees with
 * itself.
 */
function reusedNetwork(envName: EnvName) {
  const net = fixtureEnvironment(envName).network;
  assert.ok(net, `${envName}: the fixture supplies no reused network, so nothing below has a subject`);
  return net;
}

/** The alias name of a key declared in one environment's security stack, by logical id. */
function aliasOfKey(envName: EnvName, keyLogicalId: string): unknown {
  const alias = Object.values(allResources(envName, "Security")).find(
    (candidate) =>
      candidate.Type === "AWS::KMS::Alias" && referencedLogicalId(candidate.Properties?.TargetKeyId) === keyLogicalId,
  );
  assert.ok(alias, `${keyLogicalId} has no alias, so the key cannot be identified`);
  return alias.Properties?.AliasName;
}

describe("security properties: exposure", () => {
  for (const envName of ALL_ENV_NAMES) {
    it(`${envName}: no security group Xaviour creates accepts traffic from a CIDR or a prefix list`, () => {
      /*
       * THE most important network assertion in this suite.
       *
       * Under the old dedicated-VPC design a security-group mistake left a task
       * unreachable anyway, because the task had no routable address. Reusing the
       * shared VPC removes that second line of defence: the Phase 5 task will
       * carry a public IPv4 address, so a single CIDR ingress rule on the
       * application group is the one edit that would make it genuinely reachable
       * from the internet.
       *
       * Prefix lists are checked alongside CIDRs because a SourcePrefixListId is
       * the other way to name a non-group peer, and a check that only reads
       * CidrIp would wave it through.
       */
      const rules = everyIngressRule(envName);
      assert.ok(rules.length > 0, "no ingress rules at all — this would pass vacuously");

      for (const { source, properties } of rules) {
        assert.equal(properties.CidrIp, undefined, `${source} accepts traffic from an IPv4 CIDR`);
        assert.equal(properties.CidrIpv6, undefined, `${source} accepts traffic from an IPv6 CIDR`);
        assert.equal(properties.SourcePrefixListId, undefined, `${source} accepts traffic from a prefix list`);
        assert.ok(properties.SourceSecurityGroupId, `${source} names no source security group`);
      }
    });

    it(`${envName}: the only way into the application is the EXISTING load balancer's group, imported not created`, () => {
      const net = reusedNetwork(envName);
      const groups = securityGroupIdsByName(envName);
      const appGroupId = groups.get(resourceName(envName, "app"));
      assert.ok(appGroupId, "expected the application security group");

      // Nothing named "alb" is CREATED here. If a group by that name ever appears
      // in this stack it means the app started building its own load balancer
      // instead of reusing the one the live landing page already answers on.
      assert.equal(
        groups.get(resourceName(envName, "alb")),
        undefined,
        "the load balancer's group must be imported from the account, never declared by this app",
      );

      const inbound = everyIngressRule(envName).filter((rule) => rule.targetGroup === appGroupId);
      assert.equal(inbound.length, 1, "the application group must have exactly one way in");

      const [rule] = inbound;
      assert.ok(rule);
      // A literal sg-id, not a Ref: a Ref would mean the peer is a group this
      // stack declares, which is precisely the thing that must not happen.
      assert.equal(
        rule.properties.SourceSecurityGroupId,
        net.albSecurityGroupId,
        "the peer must be the injected ALB group id",
      );
      assert.equal(rule.properties.IpProtocol, "tcp");
      assert.equal(rule.properties.FromPort, fixtureEnvironment(envName).service.containerPort);
      assert.equal(rule.properties.FromPort, rule.properties.ToPort, "the application accepts a port RANGE");
    });

    it(`${envName}: nothing in this app writes a rule INTO the imported load balancer group`, () => {
      /*
       * The observable consequence of importing that group with mutable: false.
       * Without it, any addIngressRule downstream would silently edit the
       * security group the LIVE landing page depends on — a production incident
       * dressed up as an infrastructure change. Immutability itself is a synth-
       * time property; what reaches CloudFormation is the absence of any rule
       * whose GroupId is that group, which is what this checks.
       */
      const net = reusedNetwork(envName);
      const rules = Object.entries(allResources(envName, "Network")).filter(
        ([, resource]) =>
          resource.Type === "AWS::EC2::SecurityGroupIngress" || resource.Type === "AWS::EC2::SecurityGroupEgress",
      );
      assert.ok(rules.length > 0, "no standalone rules at all — this would pass vacuously");

      for (const [logicalId, resource] of rules) {
        assert.notEqual(
          resource.Properties?.GroupId,
          net.albSecurityGroupId,
          `${logicalId} modifies the shared load balancer group, which this app does not own`,
        );
      }
    });

    it(`${envName}: the database is not public, and sits only in the local-route-only subnets it was given`, () => {
      const net = reusedNetwork(envName);
      const instances = Object.entries(allResources(envName, "Data")).filter(
        ([, resource]) => resource.Type === "AWS::RDS::DBInstance",
      );
      assert.equal(instances.length, 1, "expected exactly one database in this environment");
      const [logicalId, instance] = instances[0]!;

      assert.equal(instance.Properties?.PubliclyAccessible, false, `${logicalId} must not be public`);

      /*
       * Independent of the flag above: placement is the control that still holds
       * if someone flips PubliclyAccessible in a future edit.
       *
       * The subnets are IMPORTED now, so there is no CDK subnet tag to read and
       * no route table in this app to inspect — "isolated" is a fact about the
       * account, verified in Phase 4C, and carried into the app as the injected
       * dataSubnetIds. Pinning the ids is therefore the strongest statement this
       * template can support: the database is in those subnets and specifically
       * not in the public ones the future task will use.
       */
      const subnetGroup = resolveReference(instance.Properties?.DBSubnetGroupName, stackNameFor(envName, "Data"));
      assert.ok(subnetGroup, `${logicalId}: the subnet group could not be resolved`);
      const subnetIds = (subnetGroup.resource.Properties?.SubnetIds ?? []) as unknown[];
      assert.ok(subnetIds.length > 0, "the subnet group places the database nowhere");

      assert.deepEqual(
        [...subnetIds].sort(),
        [...net.dataSubnetIds].sort(),
        "the database must sit in the data subnets, and in no others",
      );
      for (const subnetId of subnetIds) {
        assert.ok(
          !net.publicSubnetIds.includes(subnetId as string),
          `${logicalId} sits in ${String(subnetId)}, which routes to the internet gateway`,
        );
      }
    });

    it(`${envName}: the database accepts 5432 from the app and migration groups and from NOTHING else`, () => {
      const groups = securityGroupIdsByName(envName);
      const dbGroupId = groups.get(resourceName(envName, "db"));
      const appGroupId = groups.get(resourceName(envName, "app"));
      const migrationGroupId = groups.get(resourceName(envName, "db", "migration"));
      assert.ok(dbGroupId && appGroupId && migrationGroupId, "expected the db, app and migration security groups");

      const rules = everyIngressRule(envName).filter((rule) => rule.targetGroup === dbGroupId);
      assert.equal(rules.length, 2, "expected exactly two ways into the database");

      const sources = new Set<string>();
      for (const { source, properties } of rules) {
        // Never a CIDR: not the internet, and not a "temporary" office range either.
        assert.equal(properties.CidrIp, undefined, `${source} reaches the database from a CIDR`);
        assert.equal(properties.CidrIpv6, undefined, `${source} reaches the database from a CIDR`);
        assert.equal(properties.IpProtocol, "tcp", source);
        assert.equal(properties.FromPort, POSTGRES_PORT, source);
        assert.equal(properties.ToPort, POSTGRES_PORT, `${source} opens more than the database port`);

        const sourceGroup = referencedLogicalId(properties.SourceSecurityGroupId);
        assert.ok(sourceGroup, `${source} has no source security group`);
        sources.add(sourceGroup);
      }
      assert.deepEqual(
        [...sources].sort(),
        [appGroupId, migrationGroupId].sort(),
        "the approved sources are the application and migration groups, and only those",
      );
    });

    it(`${envName}: the database instance attaches the dedicated database security group only`, () => {
      const instance = Object.values(allResources(envName, "Data")).find(
        (resource) => resource.Type === "AWS::RDS::DBInstance",
      );
      assert.ok(instance, "expected a database instance");

      const attached = (instance.Properties?.VPCSecurityGroups ?? []) as unknown[];
      assert.equal(attached.length, 1, "the database must carry exactly one security group");
      const resolved = resolveReference(attached[0], stackNameFor(envName, "Data"));
      assert.ok(resolved, "the attached security group could not be resolved across stacks");
      assert.equal(resolved.resource.Type, "AWS::EC2::SecurityGroup");
      assert.equal(
        resolved.resource.Properties?.GroupName,
        resourceName(envName, "db"),
        "the database must use the dedicated database security group, not a shared one",
      );
    });
  }
});

describe("security properties: data at rest", () => {
  for (const envName of ALL_ENV_NAMES) {
    it(`${envName}: storage is encrypted with the Xaviour data CMK — not the token vault, not aws/rds`, () => {
      const instance = Object.values(allResources(envName, "Data")).find(
        (resource) => resource.Type === "AWS::RDS::DBInstance",
      );
      assert.ok(instance, "expected a database instance");
      assert.equal(instance.Properties?.StorageEncrypted, true, "storage encryption must be on");

      // An absent KmsKeyId means the AWS-managed aws/rds key: encrypted, but not
      // with a key whose policy we control or whose use we can audit.
      const resolved = resolveReference(instance.Properties?.KmsKeyId, stackNameFor(envName, "Data"));
      assert.ok(resolved, "KmsKeyId must resolve to a key this app declares");
      assert.equal(resolved.resource.Type, "AWS::KMS::Key");

      // Which key it is: the alias is the only human-readable identity a CMK has.
      assert.equal(
        aliasOfKey(envName, resolved.logicalId),
        kmsAlias(envName, "data"),
        "the database must use the data CMK — the token-vault key is deliberately one-principal",
      );
    });

    it(`${envName}: deletion protection is on, and the backups outlive the instance`, () => {
      const instance = Object.values(allResources(envName, "Data")).find(
        (resource) => resource.Type === "AWS::RDS::DBInstance",
      );
      assert.ok(instance, "expected a database instance");
      assert.equal(instance.Properties?.DeletionProtection, true, "deletion protection must be on");
      assert.equal(instance.Properties?.DeleteAutomatedBackups, false, "backups must survive the instance");
      assert.ok((instance.Properties?.BackupRetentionPeriod as number) > 0, "automated backups must be retained");
      assert.equal(instance.DeletionPolicy, "Retain", "a stack delete must not take the database with it");
      assert.equal(instance.UpdateReplacePolicy, "Retain", "a replacing update must not drop the old instance");

      // The template is downstream of config; an environment that could switch
      // this off would make the assertion above true only by coincidence.
      assert.equal(fixtureEnvironment(envName).database.deletionProtection, true);
    });

    it(`${envName}: every secret is encrypted with the data CMK specifically, not merely with "a" CMK`, () => {
      /*
       * "KmsKeyId is set" is the weak form of this check, and it is satisfied by
       * the TOKEN-VAULT key. That key's policy is deliberately one-principal and
       * carries a mandatory encryption context, so pointing a secret at it would
       * either fail at runtime or force that policy open — and the whole reason
       * there are two CMKs is that the key protecting OAuth tokens must not also
       * be the key half a dozen AWS services hold grants on.
       */
      const secrets = secretsIn(envName);
      assert.equal(secrets.length, 3, "expected the app, runtime and master secrets");

      for (const [logicalId, secret] of secrets) {
        const owningStack = stackNameFor(envName, logicalId in allResources(envName, "Security") ? "Security" : "Data");
        const resolved = resolveReference(secret.Properties?.KmsKeyId, owningStack);
        assert.ok(resolved, `${logicalId} falls back to the AWS-owned key, or names a key this app cannot resolve`);
        assert.equal(resolved.resource.Type, "AWS::KMS::Key");
        assert.equal(
          aliasOfKey(envName, resolved.logicalId),
          kmsAlias(envName, "data"),
          `${logicalId} must use the data CMK`,
        );
      }
    });

    it(`${envName}: each Deny resource policy is attached to a DIFFERENT secret this app declares`, () => {
      /*
       * The sibling suite counts three policies against three secrets and checks
       * that each one denies. Counting cannot see the failure that matters here:
       * three policies attached to two secrets passes a count and leaves one
       * secret readable by every principal in this shared account that holds
       * GetSecretValue on `*`. So each policy's SecretId is followed instead.
       *
       * The master credential's policy points at the SecretTargetAttachment
       * rather than at the secret — that is CDK's own indirection for a generated
       * credential, and the attachment carries the real SecretId, so it is
       * followed one further hop.
       */
      const declaredSecretIds = new Set(secretsIn(envName).map(([logicalId]) => logicalId));
      const policies = (["Security", "Data"] as const).flatMap((component) =>
        Object.entries(allResources(envName, component))
          .filter(([, resource]) => resource.Type === "AWS::SecretsManager::ResourcePolicy")
          .map(([logicalId, resource]) => ({ component, logicalId, resource })),
      );
      assert.equal(policies.length, 3, "expected one resource policy per secret");

      const protectedSecrets = new Set<string>();
      for (const { component, logicalId, resource } of policies) {
        let target = resolveReference(resource.Properties?.SecretId, stackNameFor(envName, component));
        assert.ok(target, `${logicalId}: its SecretId does not resolve to anything in this stack`);
        if (target.resource.Type === "AWS::SecretsManager::SecretTargetAttachment") {
          target = resolveReference(target.resource.Properties?.SecretId, target.stack);
          assert.ok(target, `${logicalId}: the attachment it names points at no secret`);
        }
        assert.equal(target.resource.Type, "AWS::SecretsManager::Secret", `${logicalId} protects a non-secret`);
        assert.ok(declaredSecretIds.has(target.logicalId), `${logicalId} protects a secret from outside this app`);
        assert.ok(!protectedSecrets.has(target.logicalId), `two policies protect ${target.logicalId}, so one secret is bare`);
        protectedSecrets.add(target.logicalId);
      }
      assert.deepEqual(
        [...protectedSecrets].sort(),
        [...declaredSecretIds].sort(),
        "every secret this app declares must be covered by exactly one Deny policy",
      );
    });

    it(`${envName}: DEFECT — the generated master credential is the one secret a stack delete takes with it`, () => {
      /*
       * PINNED, NOT ENDORSED. The two secrets the security stack declares set
       * removalPolicy: RETAIN explicitly. The master credential does not, because
       * it is created inside `rds.Credentials.fromGeneratedSecret`, where CDK's
       * default is DESTROY — and nothing in that call exposes a removal policy.
       *
       * Why it matters: the database itself is RETAIN with deletion protection
       * on, so `cdk destroy` on the data stack leaves a live production database
       * standing while CloudFormation schedules the credential that owns its
       * schema for deletion. Recoverable inside the Secrets Manager recovery
       * window; after that only by resetting the master password out of band.
       * UpdateReplacePolicy is Delete too, so a change that replaces the secret
       * drops the old one rather than orphaning it.
       *
       * FIX (one line, in lib/data-stack.ts, after the instance is created):
       *   this.instance.secret?.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
       *
       * This test asserts the CURRENT state on purpose, so the gap is visible in
       * the suite instead of in an incident. When the fix lands this test fails —
       * replace it then with the Retain assertion the other two secrets get.
       */
      const master = secretsIn(envName).find(([, secret]) => secret.Properties?.Name === dbMasterSecretName(envName));
      assert.ok(master, "expected the master credential secret");
      assert.equal(
        master[1].DeletionPolicy,
        "Delete",
        "the master credential is now retained — the defect is fixed, so delete this test",
      );

      // The secrets this app declares directly ARE retained; that half must hold.
      for (const [logicalId, secret] of secretsIn(envName)) {
        if (secret.Properties?.Name === dbMasterSecretName(envName)) continue;
        assert.equal(secret.DeletionPolicy, "Retain", `${logicalId} must survive a stack delete`);
        assert.equal(secret.UpdateReplacePolicy, "Retain", `${logicalId} must survive a replacing update`);
      }
    });
  }
});
