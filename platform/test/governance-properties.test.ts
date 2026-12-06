/*
 * Governance properties that hold across the WHOLE synthesized output: logging,
 * tagging, region containment, and the absence of embedded secrets.
 *
 * These are the rules that are cheap to state and easy to lose one resource at a
 * time. A log group added later with no retention bills forever and nobody
 * notices; a hardcoded ARN in another region does not change any stack's region,
 * so no region check sees it; a credential pasted into a template looks exactly
 * like configuration.
 *
 * WHAT PHASE 4C CHANGED HERE, and why the tagging rules got MORE load-bearing
 * rather than less: the app no longer creates a network. It adds security groups
 * to the account's existing VPC, alongside the unrelated landing-page workload
 * that already lives there. Nothing about the VPC itself says "Xaviour" — the
 * tags and the `xaviour-<env>-` names on the resources this app DOES create are
 * now the only way to tell one side of the account from the other on a bill, in
 * a console listing or during an access review.
 *
 * Two checks that used to live here were deleted rather than weakened, because
 * the resources they read no longer exist: the container log-configuration check
 * and the container environment-variable scan both needed an ECS task
 * definition, and Phase 4C ships no service, no task definition and no image.
 * They belong with the compute stack and return with it in Phase 5. The
 * credential scan survives in a form that does not need containers — see below.
 *
 * The region scan here is deliberately stricter than the co-tenant guard in
 * config/guardrails.ts. That guard refuses a named forbidden region. This one
 * collects EVERY region-shaped string in every template and asserts the set is
 * exactly {eu-west-1} — so a us-east-1 ARN, an eu-central-1 endpoint or an
 * inference profile routing outside the home region fails without anyone having
 * had to predict which region would be the mistake.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { ALL_ENV_NAMES } from "../config/environments";
import { COTENANT } from "../config/cotenant";
import { COTENANT_REGION, HOME_REGION } from "../config/guardrails";
import { MANDATORY_TAG_KEYS, mandatoryTags } from "../config/tags";
import { fixtureEnvironment } from "../config/environments";
import { PROJECT, PROJECT_TAG } from "../config/naming";
import { scannable, stackNameFor, tagValue } from "./cfn";
import { allRawTemplates, allResources, assembly, resourcesOfType } from "./synth";

/** Any AWS regional identifier, including partitions this account will never use. */
const REGION_PATTERN = /\b(?:us|eu|ap|sa|ca|me|af|il|mx|cn)-(?:gov-)?[a-z]+-\d\b/g;

/**
 * The resources a tag has to be on for the shared account to stay attributable.
 * Named explicitly rather than derived, so the test cannot go green because the
 * list it iterated happened to be empty.
 *
 * The list is exactly what this app CREATES after Phase 4C. AWS::EC2::VPC left
 * it because the VPC is imported — it belongs to the account, this app cannot
 * tag it, and asserting on a resource nobody synthesizes would fail the
 * "would be vacuous" guard below rather than protect anything. The ECS service,
 * task definition and load balancer left for the same reason: there is no
 * compute stack in this phase. The ECR repository and the ECS cluster are new
 * and stay: the repository holds production image history, and the cluster is
 * what the task-role trust policies pin to, so both want to be attributable the
 * day they appear rather than the day something runs in them.
 */
const CROWN_JEWEL_TYPES = [
  "AWS::EC2::SecurityGroup",
  "AWS::KMS::Key",
  "AWS::SecretsManager::Secret",
  "AWS::RDS::DBInstance",
  "AWS::Logs::LogGroup",
  "AWS::IAM::Role",
  "AWS::ECR::Repository",
  "AWS::ECS::Cluster",
];

/**
 * Credential shapes that must never appear as a literal anywhere in a template.
 *
 * Each pattern here is unambiguous enough to run over an entire template. The
 * earlier list also carried a `password=`/`secret:` heuristic, which worked only
 * while the scan was limited to container environment variables: a
 * CloudFormation template legitimately contains "SecretString",
 * "MasterUserPassword" and "{{resolve:secretsmanager:…}}" throughout, so that
 * pattern template-wide would fire on correct code and teach everyone to ignore
 * it. The literal-password property is asserted directly instead, by the two
 * tests below that read MasterUserPassword and SecretString.
 */
const CREDENTIAL_SHAPES: ReadonlyArray<readonly [string, RegExp]> = [
  ["an AWS access key id", /\bAKIA[0-9A-Z]{16}\b/],
  ["a PEM private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["a bearer-style token", /\b(?:sk|pk|ghp|xox[baprs])[-_][A-Za-z0-9]{16,}\b/],
];

describe("governance: logging", () => {
  it("every log group in the platform declares an explicit retention", () => {
    const groups = resourcesOfType("AWS::Logs::LogGroup");
    assert.ok(groups.length > 0, "expected log groups");
    for (const { stack, logicalId, resource } of groups) {
      const retention = resource.Properties?.RetentionInDays;
      assert.equal(typeof retention, "number", `${stack}/${logicalId} keeps logs forever, and pays forever`);
      assert.ok((retention as number) > 0, `${stack}/${logicalId}`);
    }
  });

  it("the application log group is declared by this app, not left for ECS to create", () => {
    /*
     * The reason this survives the compute stack's removal. ECS creates a log
     * group on first write with NO retention and the AWS-owned key, and the only
     * moment to set either in IaC is BEFORE anything writes. Phase 5 attaches a
     * task definition to a group that must already exist; if this assertion ever
     * stops finding it, the Phase 5 service will silently get the ECS-created
     * one instead.
     */
    for (const envName of ALL_ENV_NAMES) {
      const foundation = Object.values(allResources(envName, "Foundation"));
      const groups = foundation.filter((resource) => resource.Type === "AWS::Logs::LogGroup");
      assert.equal(groups.length, 1, `${envName}: expected exactly one application log group in the foundation stack`);
      assert.equal(groups[0]?.Properties?.LogGroupName, `/${PROJECT}/${envName}/app`);
    }
  });
});

describe("governance: tagging", () => {
  for (const envName of ALL_ENV_NAMES) {
    it(`${envName}: every crown-jewel resource carries the mandatory tags with the right VALUES`, () => {
      const expected = mandatoryTags(fixtureEnvironment(envName));

      /*
       * The literals matter. Comparing only against mandatoryTags() would check
       * that the tagging aspect reached each resource while saying nothing about
       * whether the values are the agreed ones — a drift in config/tags.ts would
       * move both sides of the comparison and pass. Project in particular is the
       * tag that separates Xaviour from the other workload on this bill.
       */
      assert.equal(expected.Project, "Xaviour");
      assert.equal(expected.ManagedBy, "CDK");
      assert.equal(expected.Environment, envName);
      assert.equal(expected.DataClassification, fixtureEnvironment(envName).dataClassification);
      assert.ok(!expected.Owner.includes("@"), "Owner is a team handle; tags are readable by anyone with billing");

      const stackPrefix = stackNameFor(envName, "");
      for (const type of CROWN_JEWEL_TYPES) {
        const found = resourcesOfType(type).filter(({ stack }) => stack.startsWith(stackPrefix));
        assert.ok(found.length > 0, `no ${type} found in ${envName} — the tag check would be vacuous`);
        for (const { stack, logicalId, resource } of found) {
          for (const key of MANDATORY_TAG_KEYS) {
            assert.equal(tagValue(resource, key), expected[key], `${stack}/${logicalId} tag ${key}`);
          }
        }
      }
    });

    it(`${envName}: every security group added to the shared VPC is attributable by tag and by name`, () => {
      /*
       * New with the reuse decision, and the reason it is worth its own test:
       * these groups do not sit in a VPC of our own any more. They sit next to
       * the landing page's groups in a VPC this app does not own and cannot tag,
       * where the console shows a flat list of sg-… ids. The Project tag and the
       * `xaviour-<env>-` name are the whole of what says which side of the
       * account a group belongs to — so a group added later without either is
       * one nobody will dare delete.
       */
      const groups = Object.entries(allResources(envName, "Network")).filter(
        ([, resource]) => resource.Type === "AWS::EC2::SecurityGroup",
      );
      assert.ok(groups.length > 0, `${envName}: no security groups — this app's only presence in the shared VPC`);

      for (const [logicalId, resource] of groups) {
        assert.equal(tagValue(resource, "Project"), PROJECT_TAG, `${logicalId} is not attributable to Xaviour`);
        assert.equal(tagValue(resource, "Environment"), envName, `${logicalId} does not say which environment it is`);
        const name = resource.Properties?.GroupName;
        assert.equal(typeof name, "string", `${logicalId} has no physical name, so it is only findable by sg-… id`);
        assert.ok(
          (name as string).startsWith(`${PROJECT}-${envName}-`),
          `${logicalId} is named ${String(name)}, which does not identify the project or the environment`,
        );
      }
    });
  }
});

describe("governance: region containment", () => {
  it("every synthesized stack targets eu-west-1", () => {
    assert.ok(assembly.stacksRecursively.length > 0, "nothing was synthesized");
    for (const artifact of assembly.stacksRecursively) {
      assert.equal(artifact.environment.region, HOME_REGION, artifact.stackName);
    }
  });

  it("no region string other than eu-west-1 appears anywhere in the templates", () => {
    // Catches what a stack-region check cannot: a hardcoded ARN, a service
    // endpoint hostname, or an environment variable pointing somewhere else.
    const found = new Set<string>();
    for (const [, template] of allRawTemplates()) {
      for (const match of scannable(template).match(REGION_PATTERN) ?? []) found.add(match);
    }
    assert.ok(found.size > 0, "no region string at all — the scan is not reading the templates");
    assert.deepEqual([...found], [HOME_REGION], "a template names a region other than the home region");
  });

  it("no template names the co-tenant region or a co-tenant resource", () => {
    for (const [name, template] of allRawTemplates()) {
      const rendered = scannable(template);
      assert.ok(!rendered.includes(COTENANT_REGION), `${name} references ${COTENANT_REGION}`);
      assert.ok(!new RegExp(COTENANT.resourceNamePattern, "i").test(rendered), `${name} references a co-tenant resource`);
    }
  });
});

describe("governance: no embedded secrets", () => {
  it("every database password is resolved from Secrets Manager at deploy time", () => {
    const instances = resourcesOfType("AWS::RDS::DBInstance");
    assert.ok(instances.length > 0, "expected a database");
    for (const { stack, logicalId, resource } of instances) {
      const password = resource.Properties?.MasterUserPassword;
      assert.notEqual(typeof password, "string", `${stack}/${logicalId} carries a literal master password`);
      assert.ok(
        JSON.stringify(password).includes("{{resolve:secretsmanager:"),
        `${stack}/${logicalId} must resolve its password from Secrets Manager`,
      );
    }
  });

  it("no secret carries a value written by CDK", () => {
    const secrets = resourcesOfType("AWS::SecretsManager::Secret");
    assert.ok(secrets.length > 0, "expected secrets");
    for (const { stack, logicalId, resource } of secrets) {
      assert.equal(resource.Properties?.SecretString, undefined, `${stack}/${logicalId} has a literal SecretString`);
      assert.notEqual(
        resource.Properties?.GenerateSecretString,
        undefined,
        `${stack}/${logicalId} must be generated at deploy time`,
      );
    }
  });

  it("no template contains anything credential-shaped as a literal", () => {
    /*
     * Every secret this platform uses arrives as an ARN resolved at deploy or
     * run time, so a literal that LOOKS like a credential is a defect wherever
     * it appears. The scan used to read container environment variables only;
     * with no task definition in this phase that version would have examined
     * nothing and passed. Reading the whole template is both the honest
     * replacement and the stronger check — a key pasted into a policy, a
     * description or a CfnOutput is caught too.
     */
    const templates = allRawTemplates();
    assert.ok(templates.length > 0, "no templates were scanned");
    for (const [name, template] of templates) {
      const rendered = scannable(template);
      for (const [label, pattern] of CREDENTIAL_SHAPES) {
        assert.ok(!pattern.test(rendered), `${name} contains something shaped like ${label}`);
      }
    }
  });

  it("no NoEcho parameter carries a default value", () => {
    for (const [name, template] of allRawTemplates()) {
      for (const [parameter, definition] of Object.entries(template.Parameters ?? {})) {
        if (definition.NoEcho !== true) continue;
        assert.equal(definition.Default, undefined, `${name}: parameter ${parameter} has a default secret value`);
      }
    }
  });
});
