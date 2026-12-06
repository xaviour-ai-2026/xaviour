/*
 * Privilege separation, proven on the two roles rather than described.
 *
 * The design's central claim is that the identity serving requests is the
 * weaker of the two: it can use the token vault, read its own two secrets and
 * invoke an approved model, and that is all. Writing the schema belongs to a
 * different principal.
 *
 * TWO ROLES, NOT THREE, and that is the Phase 4C shape rather than a regression.
 * The task EXECUTION role — pull the image, write the log stream — lived in the
 * compute stack, and the compute stack is gone: `apps/web` has no deployable
 * container artifact yet, so there is no service, no task definition and nothing
 * for an execution role to be attached to. It returns in Phase 5 with the image.
 * What must NOT happen in the meantime is its privileges being folded into one
 * of the surviving task roles "so the deploy has something to pull with"; that
 * is asserted below, because it is the quiet way this split dies.
 *
 * A claim like this fails quietly. Nothing breaks when the application role
 * gains `ecs:RunTask`; nothing breaks when a managed policy is attached "just to
 * unblock the deploy"; nothing breaks when the migration task ends up sharing a
 * role. Each of those is asserted here, individually, so it fails loudly.
 *
 * The subtle one is "the application cannot perform migrations". The obvious
 * route is holding the schema-owning credential, and the sibling data-protection
 * suite covers that. The routes checked here are the indirect ones: launching
 * the migration task, passing its role, or assuming it. Any one of them makes
 * the two-credential split cosmetic.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { ALL_ENV_NAMES } from "../config/environments";
import { clusterName, dbMasterSecretName, resourceName } from "../config/naming";
import {
  actionsOf,
  resourcesOf,
  roleLogicalId,
  statementsForRoleId,
  type PolicyStatement,
} from "./cfn";
import { allResources, allResourcesForEnv } from "./synth";

/**
 * Everything the departed execution role held, as action prefixes.
 *
 * Neither surviving role may carry any of them. The execution role is the one
 * identity a CI pipeline can reach, so keeping image-pull and log-write apart
 * from token-vault decryption is the point of having had three roles at all —
 * merging them while the compute stack is away would silently undo it.
 */
const EXECUTION_ROLE_PREFIXES = ["ecr:", "ecs:", "logs:"];

describe("least privilege", () => {
  for (const envName of ALL_ENV_NAMES) {
    const appRoleName = resourceName(envName, "app", "task");
    const migrationRoleName = resourceName(envName, "db", "migration-task");

    const appStatements = (): PolicyStatement[] =>
      statementsForRoleId(envName, "Security", roleLogicalId(envName, "Security", appRoleName));
    const migrationStatements = (): PolicyStatement[] =>
      statementsForRoleId(envName, "Security", roleLogicalId(envName, "Security", migrationRoleName));

    it(`${envName}: the application task role has no wildcard action, no wildcard resource, no managed policy`, () => {
      const statements = appStatements();
      assert.ok(statements.length > 0, "the application role has no policy at all — the check would be vacuous");

      for (const statement of statements) {
        // Explicit least privilege was chosen over broad-allow-plus-Deny, so a
        // Deny appearing here means the shape has changed, not that it got safer.
        assert.notEqual(statement.Effect, "Deny", `${statement.Sid}: privileges are granted, never carved out`);
        for (const action of actionsOf(statement)) {
          assert.notEqual(action, "*", `${statement.Sid}: Action "*" on the runtime role`);
          assert.ok(!action.endsWith(":*"), `${statement.Sid}: "${action}" is a whole-service wildcard`);
        }
        for (const resource of resourcesOf(statement)) {
          assert.notEqual(resource, "*", `${statement.Sid}: Resource "*" on the runtime role`);
        }
      }

      const role = allResources(envName, "Security")[roleLogicalId(envName, "Security", appRoleName)];
      assert.deepEqual(
        (role?.Properties?.ManagedPolicyArns ?? []) as unknown[],
        [],
        "the application role must carry no AWS-managed policy — Administrator and PowerUser included",
      );
    });

    it(`${envName}: exactly four roles exist in the whole environment, with two different policy documents`, () => {
      // Every stack in the environment, not only the Security stack: a role
      // created by the data or foundation stack would be a principal nobody
      // reviewed, and looking only where roles are expected would never see it.
      // Phase 5 added the two EXECUTION roles (image pull + log write, one per
      // task definition) alongside the two task roles. No fifth.
      const roles = allResourcesForEnv(envName).filter((resource) => resource.Type === "AWS::IAM::Role");
      assert.deepEqual(
        roles.map((role) => role.Properties?.RoleName).sort(),
        [
          appRoleName,
          migrationRoleName,
          resourceName(envName, "app", "execution"),
          resourceName(envName, "migration", "execution"),
        ].sort(),
        "four roles — two task identities, two execution identities — and no fifth that nobody reviewed",
      );

      const documents = [JSON.stringify(appStatements()), JSON.stringify(migrationStatements())];
      assert.equal(new Set(documents).size, 2, "the two roles share a policy document, so one of them is over-privileged");
    });

    it(`${envName}: no IAM policy ANYWHERE in the environment carries a wildcard or a broad managed policy`, () => {
      /*
       * Platform-wide, not per-role (restored from the deleted compute-exposure
       * suite): the per-role checks above only see the roles they name, so a
       * wildcard on the migration role — or on a standalone policy CDK
       * generates from a grant() in another stack — needs this sweep to fail.
       */
      const documents: { origin: string; statements: PolicyStatement[] }[] = [];
      for (const resource of allResourcesForEnv(envName)) {
        const props = resource.Properties ?? {};
        if (resource.Type === "AWS::IAM::Role") {
          for (const inline of (props.Policies ?? []) as { PolicyName?: unknown; PolicyDocument?: { Statement?: unknown } }[]) {
            documents.push({
              origin: `role ${String(props.RoleName)} / ${String(inline.PolicyName)}`,
              statements: (inline.PolicyDocument?.Statement ?? []) as PolicyStatement[],
            });
          }
          const managed = JSON.stringify(props.ManagedPolicyArns ?? []);
          for (const banned of ["AdministratorAccess", "PowerUserAccess", "FullAccess"]) {
            assert.ok(!managed.includes(banned), `role ${String(props.RoleName)} carries a ${banned}-class managed policy`);
          }
        }
        if (resource.Type === "AWS::IAM::Policy" || resource.Type === "AWS::IAM::ManagedPolicy") {
          documents.push({
            origin: `${resource.Type} ${String(props.PolicyName ?? props.ManagedPolicyName)}`,
            statements: ((props.PolicyDocument as { Statement?: unknown } | undefined)?.Statement ?? []) as PolicyStatement[],
          });
        }
      }
      assert.ok(documents.length > 0, "no IAM policy found anywhere — the sweep would be vacuous");

      for (const { origin, statements } of documents) {
        for (const statement of statements) {
          for (const action of actionsOf(statement)) {
            assert.notEqual(action, "*", `${origin}: Action "*"`);
            assert.ok(!action.endsWith(":*"), `${origin}: "${action}" is a whole-service wildcard`);
          }
          // The ONE sanctioned pairing: ecr:GetAuthorizationToken cannot be
          // resource-scoped (AWS requires "*"), and a statement carrying ONLY
          // that action grants nothing else. Anything broader still fails.
          const actions = actionsOf(statement);
          const isEcrAuthTokenOnly = actions.length === 1 && actions[0] === "ecr:GetAuthorizationToken";
          for (const resource of resourcesOf(statement)) {
            if (resource === "*" && isEcrAuthTokenOnly) continue;
            assert.notEqual(resource, "*", `${origin}: Resource "*"`);
          }
        }
      }
    });

    it(`${envName}: neither surviving role picked up the departed execution role's privileges`, () => {
      /*
       * The compute stack took the execution role with it. The tempting repair,
       * when Phase 5 lands, is to give the application role ecr:BatchGetImage
       * and logs:PutLogEvents rather than recreate a third identity. That would
       * make the identity a CI pipeline can reach the same identity that
       * decrypts the token vault, which is the exact collapse the three-role
       * split exists to prevent. Cheaper to fail here than to notice later.
       */
      for (const [label, statements] of [
        ["application", appStatements()],
        ["migration", migrationStatements()],
      ] as const) {
        // A role with no policy at all would satisfy every check below without
        // meaning anything, so the absence is only interesting on a real policy.
        assert.ok(statements.length > 0, `${label}: no policy at all — the check would be vacuous`);
        const rendered = JSON.stringify(statements);
        for (const prefix of EXECUTION_ROLE_PREFIXES) {
          assert.ok(
            !rendered.includes(prefix),
            `the ${label} role holds ${prefix} permissions, which belong to the execution role`,
          );
        }
      }
    });

    it(`${envName}: the application role has no path to performing a migration`, () => {
      const rendered = JSON.stringify(appStatements());

      assert.ok(
        !rendered.includes(dbMasterSecretName(envName)),
        "the application role must not reach the schema owner — that login bypasses RLS",
      );
      for (const action of ["ecs:RunTask", "ecs:StartTask", "iam:PassRole", "sts:AssumeRole", "rds:"]) {
        assert.ok(!rendered.includes(action), `the application role holds ${action}, which is a route to migrating`);
      }

      // And nothing may assume the migration role except the ECS tasks service —
      // an IAM principal here would reopen the route the credential split closes.
      const migrationRole = allResources(envName, "Security")[roleLogicalId(envName, "Security", migrationRoleName)];
      const trust = (migrationRole?.Properties?.AssumeRolePolicyDocument ?? {}) as { Statement?: PolicyStatement[] };
      assert.ok((trust.Statement ?? []).length > 0, "the migration role has no trust policy");
      for (const statement of trust.Statement ?? []) {
        const principal = (statement.Principal ?? {}) as Record<string, unknown>;
        assert.equal(principal.AWS, undefined, "only the ECS tasks service may assume the migration role");
        assert.equal(principal.Service, "ecs-tasks.amazonaws.com");
      }
    });

    it(`${envName}: every task role trusts ECS only for tasks in the XAVIOUR cluster`, () => {
      /*
       * aws:SourceAccount was the whole guard here, and in a shared account it
       * guards nothing: the other workload runs ECS in this same account. A
       * principal that can RegisterTaskDefinition and RunTask over there, holding
       * iam:PassRole for one of these roles, could start a task in THEIR cluster
       * that assumes the Xaviour application role and decrypts the token vault.
       * aws:SourceArn is what makes the cluster part of the trust decision.
       */
      /*
       * AWS LIMITATION (verified live 2026-08-26): RunTask's authorization-time
       * AssumeRole cannot satisfy a cluster-scoped SourceArn, so the MIGRATION
       * role — which only ever runs as a one-off RunTask — carries the widest
       * SUPPORTED pin instead: ECS in this account and region. The application
       * role is service-managed and keeps the full cluster pin.
       */
      // Both roles: the widest SUPPORTED pin (ECS, this account, this region) —
      // launch authorization cannot satisfy a cluster-scoped SourceArn for
      // service-managed tasks or RunTask (verified live 2026-08-26).
      const roles: Array<[string, string, string]> = [
        ["application", appRoleName, `:ecs:eu-west-1:`],
        ["migration", migrationRoleName, `:ecs:eu-west-1:`],
      ];

      for (const [label, roleName, expectedArnFragment] of roles) {
        const role = allResources(envName, "Security")[roleLogicalId(envName, "Security", roleName)];
        const trust = (role?.Properties?.AssumeRolePolicyDocument ?? {}) as { Statement?: PolicyStatement[] };
        const statements = trust.Statement ?? [];
        assert.ok(statements.length > 0, `${label}: no trust policy at all`);

        for (const statement of statements) {
          const condition = (statement as { Condition?: Record<string, Record<string, unknown>> }).Condition ?? {};

          const sourceAccount = (condition.StringEquals ?? {})["aws:SourceAccount"];
          assert.notEqual(sourceAccount, undefined, `${label}: the account condition was dropped`);

          const sourceArn = JSON.stringify((condition.ArnLike ?? {})["aws:SourceArn"] ?? null);
          assert.ok(
            sourceArn.includes(expectedArnFragment),
            `${label}: trust is not pinned to the Xaviour cluster (aws:SourceArn was ${sourceArn})`,
          );
          assert.ok(sourceArn.includes(":ecs:"), `${label}: aws:SourceArn is not an ECS ARN`);
        }
      }

      /*
       * The pin has to point at a cluster that exists, or it is a condition no
       * task can ever satisfy — green here, and a task that can never start.
       *
       * The cluster now lives in the FOUNDATION stack, and this is the reason
       * that stack exists in a phase with no compute in it: an empty cluster
       * costs nothing and is what makes the trust above enforceable.
       */
      const clusters = Object.values(allResources(envName, "Foundation")).filter(
        (resource) => resource.Type === "AWS::ECS::Cluster",
      );
      assert.equal(clusters.length, 1, "expected exactly one cluster");
      assert.equal(clusters[0]?.Properties?.ClusterName, clusterName(envName), "the pinned cluster name must be ours");
    });
  }
});
