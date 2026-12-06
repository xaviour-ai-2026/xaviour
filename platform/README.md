# `platform/` — Xaviour product platform (CDK)

## Nothing here has been deployed

**No stack in this directory has ever been deployed, bootstrapped, or pointed at a real AWS
account.** Nothing here has a `cdk.context.json`, a real account id, ARN, email address or secret
anywhere in the tree. *This directory* has never been bootstrapped — but **the account has**:
`CDKToolkit` (qualifier `hnb659fds`, bootstrap version 32) exists in eu-west-1 and serves `infra/`.
Do not read the sentence above as "the account has no bootstrap roles"; it does, they hold
`AdministratorAccess`, and Phase 4B constrained who may assume them (see `security/README.md`). `npx cdk synth` runs offline with no credentials,
by design. Treat everything below as a reviewable proposal, not as a description of live
infrastructure.

## The decision this app implements

**One AWS account. No AWS Organization, no new accounts, no Control Tower, no landing zone.**
Operational simplicity is deliberately preferred at this stage. The earlier account-per-environment
proposal is gone; environments are distinguished by **name, CIDR and sizing**, never by an account
boundary.

That decision has two consequences the code has to handle rather than hope about:

1. **The account is shared with an unrelated workload** (the "co-tenant", in another region: ECS, RDS, S3,
   a CloudTrail trail, a budget). It is out of scope permanently — not modified, not migrated, not
   retagged, not imported, not referenced. Enforced structurally; see *Guardrails*.
2. **Region separation is not claimed as a security boundary.** It isn't one. The compensating
   control is that Xaviour owns dedicated resources end to end: its own VPC, subnets, security
   groups, ECS cluster and service, RDS instance, KMS keys, secrets, IAM roles, log groups, naming
   and tagging.

Global services (IAM, Route 53, CloudFront) are the documented exception to "eu-west-1 only". They
are region-less **resources** declared inside an eu-west-1 stack — the guard only ever inspects a
**stack's** region, so they cannot trip it.

## Why this is a separate directory from `infra/`

`infra/` manages the **live landing page** — the ALB, ECS services and shared RDS instance serving
xaviour.ai right now. It is deliberately untouched.

| | `infra/` (live) | `platform/` (this) |
|---|---|---|
| VPC | the account's default VPC, imported | purpose-built, three subnet tiers |
| Fargate | public subnets, public IPs | private subnets, no public IPs |
| Database | one shared instance, two databases | one dedicated instance, private isolated subnets |
| Image tag | defaults to `"bootstrap"` if omitted | synth **fails** without an immutable tag |
| Region targeting | implicit | asserted at synth, fails closed |

`infra/lib/db.ts` already names this moment as its own trigger: *"Before Xaviour stores real
production communication/user data, PROD will be migrated to a dedicated RDS instance."*

## Guardrails

### Region guard — three layers, because each one alone can be bypassed

| Layer | Where | Catches |
|---|---|---|
| Constructor assertion | `lib/xaviour-stack.ts` — every stack extends `XaviourStack` | The common case, at the moment the stack is created, before any template exists. There is no code path that creates a Xaviour stack and skips the check, because creating one *is* the check. |
| `RegionGuard` Aspect | `config/guardrails.ts`, applied to the App in `bin/platform.ts` | A stack that extends `cdk.Stack` directly and therefore never ran the constructor assertion. **This is the layer a "remember to call the helper" design cannot provide.** |
| Post-synth template scan | `assertNoForbiddenReferences()`, called by `synthesizePlatform()` | A co-tenant ARN in an IAM policy, a co-tenant cluster name in an environment variable, an imported log group from the other project — none of which change a stack's region. |

All three **throw**. A warning annotation would still write a deployable template.

`XaviourStackProps.env` is also narrowed to `Required<Pick<cdk.Environment, "account" | "region">>`,
so an environment-agnostic stack is a **compile error**, not a runtime surprise.

### Co-tenant guard

`config/guardrails.ts` holds an **allowlist** (`PERMITTED_REGIONS = ["eu-west-1"]`) and a separate
**forbidden list** (the co-tenant's region, read from `config/cotenant.private.json`; see `config/cotenant.ts`). They are separate so the error message can say *why*:
"us-east-1 is not permitted" is a typo; "this region belongs to another workload" is somebody about
to damage a system they do not own.

The post-synth scan then reads every rendered template and refuses any that matches the co-tenant's
region or its resource-name pattern. The CDK analytics resource (`AWS::CDK::Metadata`) is stripped before scanning —
it is a machine-generated base64 blob, and a chance substring inside it would make the guard fail at
random, which is the worst possible property for a guard whose job is to be trusted.

`test/guardrails.test.ts` builds things that *should* be refused and checks that they are — including
both bypasses above. A guardrail nobody has watched fail is a comment.

## Which `xaviour*` resource is which

Two CDK apps, one account, similar names. **Ownership is decided by which CDK app creates the
resource, never by the shape of the name.** `infra/` owns everything currently deployed in
eu-west-1; `platform/` owns nothing yet. Until the first Phase 4C deploy, **every live `xaviour*`
resource in this account is the landing page** — including ones that carry an environment segment,
so the segment does not tell you which app owns it.

| Owner | Names |
|---|---|
| `infra/` — landing page, **LIVE** | ECS cluster `xaviour`, services `xaviour-prod` / `xaviour-dev`, RDS `xaviour-db`, ECR `xaviour-web`, ALB `xaviour`, secrets `xaviour/{master,dev,prod}/db`, log groups `/xaviour/{prod,dev}/web`, stacks `Xaviour{Base,Db,App,Ci}` |
| `platform/` — connected product, **not deployed** | `xaviour-<env>-<kind>` per `config/naming.ts`; stacks `Xaviour-<Env>-<Component>` |
| Phase 4B account baseline, **LIVE**, CLI-owned | trail `xaviour-audit`, bucket `xaviour-cloudtrail-<account>`, key `alias/xaviour-cloudtrail`, topic `xaviour-security-alerts`, rules `xaviour-*-findings`, a policy denying the co-tenant's principals |
| The co-tenant's resources (its own region and us-east-1) | A different workload. Not yours. Read-only at most. |

This matters because any `xaviour-prod*` wildcard — in a `--query`, a grep, a cost-allocation
filter or an IAM policy — matches both the live ECS service `xaviour-prod` and every future
`xaviour-prod-*` resource.

**The ACCOUNT-level baseline is not synthesized here.** CloudTrail, GuardDuty, Access Analyzer, the
deployment guardrail and the bootstrap trust pinning live in `security/` and are applied by CLI,
because they are account controls rather than application infrastructure. This README may only
claim what `npm test` proves about **templates**; it claims nothing about the live account.
`security/validate.sh` is what speaks for the account.

## The configuration contract

### The account id — resolved deliberately, never in source

`config/environments.ts` → `resolveAccount()`, in this order:

1. **CDK context** — `-c accountId=123456789012` (the explicit, per-invocation choice)
2. **Environment variable** — `XAVIOUR_ACCOUNT_ID` (the CI choice)
3. **Nothing else.** No file on disk, no default profile lookup.

Ids are validated as exactly 12 digits, and supplying the reserved placeholder `000000000000` on
purpose is rejected. When neither source is set, every stack is pinned to `000000000000` — an id AWS
does not issue — and every stack carries a loud warning. A deploy against it fails on account
mismatch. That is the point: the fallback cannot land anywhere, so it cannot land anywhere
unintended.

Everything else injected from outside source control goes through the same place
(`resolvePlatformInputs`):

| Input | Context key | Environment variable |
|---|---|---|
| Account id | `accountId` | `XAVIOUR_ACCOUNT_ID` |
| Image tag / digest | `imageTag` | `XAVIOUR_IMAGE_TAG` |
| ACM certificate ARN | `certificateArn` | `XAVIOUR_CERTIFICATE_ARN` |
| Route 53 hosted zone id | `hostedZoneId` | `XAVIOUR_HOSTED_ZONE_ID` |
| Create the DNS record | `createDnsRecord` | `XAVIOUR_CREATE_DNS_RECORD` |
| Environments to synth | `environments` | `XAVIOUR_ENVIRONMENTS` |
| Deploying IAM role/user | `deploymentPrincipalArn` | `XAVIOUR_DEPLOYMENT_PRINCIPAL_ARN` |

**The deploying principal is now an input, and it fails closed.** Because neither KMS key policy nor
any secret resource policy delegates to the account root any more (see *KMS* and *Secrets* below),
the identity running `cdk deploy` has to be named: CloudFormation needs `kms:GenerateDataKey`
through Secrets Manager to create a CMK-encrypted secret, `kms:CreateGrant` through RDS to create an
encrypted instance, and `secretsmanager:GetSecretValue` to attach the generated credential to the
database. With nothing supplied, synth, typecheck and review behave exactly as before and **the
first deploy is refused by KMS and Secrets Manager** — deliberately, because the alternative is
delegating decryption of the token vault to every identity in this shared account. Once a real
`accountId` is supplied, synth warns about it by name. Comma-separate for more than one principal.
An account-root ARN and an ARN from another account are both rejected at synth.

### Environments

`prod` is the only one a bare `cdk synth` produces. `staging` is **defined** — same account,
different name, CIDR (`10.30.0.0/16` vs `10.20.0.0/16`) and sizing — but only synthesized when asked
for by name: `-c environments=prod,staging`. It is a shape we have agreed on, not infrastructure
anyone has agreed to pay for.

Because two environments now share one namespace, **every physical resource name carries its
environment**: `xaviour-prod-app`, `alias/xaviour-prod-token-vault`, `/xaviour/prod/app`,
`xaviour/prod/db/master`. This inverts the earlier draft's rule, and it is asserted by
`governance.test.ts` — a name shared between environments fails the build.

## Reused vs created

| Asset | Status | How |
|---|---|---|
| Route 53 public hosted zone `xaviour.ai` | **Imported** | `HostedZone.fromHostedZoneAttributes` from an injected `hostedZoneId` + `zoneName`. Not `fromLookup` — that needs live credentials and writes a machine-specific `cdk.context.json`. A second zone would split authority for the domain. |
| ACM certificate (eu-west-1, `xaviour.ai` + `*.xaviour.ai`) | **Imported** | An injected ARN, validated at synth to be an ACM ARN **in the stack's own region** (an ALB cannot present a certificate from elsewhere). Reuse it only once the SANs confirm `app.xaviour.ai` is covered. |
| ECR repository | **Created** — `xaviour-<env>-app` | `lib/compute-stack.ts:107`. The verdict here was REVERSED during review: the landing page's `xaviour-web` carries a **keep-newest-25** lifecycle rule, which would eventually expire the exact digest this service is pinned to. A shared repository is a shared expiry policy. Same posture (IMMUTABLE, scanOnPush, AES256, RETAIN), separate lifecycle. |
| SES domain identity `xaviour.ai` | **Referenced only** | Appears as an ARN in one IAM statement (`ses:SendEmail` scoped to that identity). Never created, never modified. |
| CloudTrail trail | **Not touched** | The existing multi-region trail belongs to the other project and its bucket is owned by that workload. Xaviour does not import, extend or reuse it. |
| Shared RDS instance, default VPC, public-task ECS topology | **Not reused** | Connected-product data goes to the dedicated instance below, full stop. |

`compute-exposure.test.ts` asserts that **zero** `AWS::Route53::HostedZone` and
`AWS::CertificateManager::Certificate` resources are created, and that the one
`AWS::ECR::Repository` it does create is the environment-qualified `xaviour-<env>-app` and never
the landing page's `xaviour-web`. A duplicate is a defect, and defects are invisible in a diff
unless something looks for them.

**DNS is not being cut over in this phase.** The alias record for `app.xaviour.ai` is created only
when `createDnsRecord` is explicitly set *and* a `hostedZoneId` is supplied *and* a certificate
exists. Repointing production DNS must be a decision someone makes on purpose, never a side effect
of deploying an infrastructure change.

## Stacks

Deploy order is Network → Security → Data → Compute. Each boundary is drawn on **change rate and
blast radius**, not on resource category.

| Stack | Owns | Why it is its own stack |
|---|---|---|
| `Network` | VPC (2 AZs), public / app / data subnets, **one** NAT gateway, S3 gateway endpoint, all security groups | The one thing that cannot be changed in place. A CIDR is fixed at creation and every other stack references it. |
| `Security` | Token-vault CMK, data CMK, application secret, runtime DB secret, application task role, migration task role | These outlive everything. Losing the token-vault key makes every stored OAuth token permanently unreadable. The roles live here because a KMS key policy *names its principals* — split them across stacks and the two stacks need each other's outputs in both directions, which CloudFormation cannot do. |
| `Data` | RDS PostgreSQL 17, parameter group, generated owner credential, engine log group | The only stateful resource, with a different change rate and a different failure mode (data loss, not a restarted task). A routine app deploy physically cannot produce a changeset that touches it. |
| `Compute` | ECS cluster, app + migration task definitions, Fargate service, autoscaling, ALB, task **execution** role, imported ECR/ACM/Route 53 | The only stack that changes on a normal working day, and the one most likely to be handed to CI. It therefore holds nothing CI should not be able to replace. |

### Network

Two AZs. Three tiers: `public` (ALB and NAT only), `app` (`PRIVATE_WITH_EGRESS`, Fargate),
`data` (`PRIVATE_ISOLATED` — local route only, no NAT, no IGW). **One** NAT gateway; one per AZ is
the documented upgrade. The free S3 gateway endpoint is present because ECR stores layers in S3, so
without it every image pull is billed as NAT data processing.

Interface endpoints for ECR/Logs/Secrets Manager are **not** created: one NAT gateway is cheaper
than ~3 interface endpoints × 2 AZs at Early Access volume. Revisit when egress volume grows.

Egress is closed by default on both task security groups and reopened explicitly for 443 anywhere,
DNS to the VPC resolver, and NTP to Amazon Time Sync. `allowAllOutbound: false` on a Fargate task is
only safe if you then put back the things a task cannot run without — a missing DNS rule fails in a
way that looks like a network outage, and clock drift breaks SigV4 and OAuth in a way that looks
like an auth bug. The database security group originates **nothing**.

#### Egress, stated honestly

**At V1 the application tier has unrestricted outbound HTTPS.** The rule is `0.0.0.0/0` on port 443.
An earlier version of this document described it as "controlled HTTPS egress to Google APIs", which
it is not, and the difference is the one that matters in an incident:

- What the port rules **do** give you: no plaintext channel on any other port, no inbound path from
  the internet, and no route from the app tier to anything but 443, DNS, NTP and the database.
- What constrains what the application **does** is the application-layer boundary — typed actions
  and adapters — not the network.
- What a **compromised container** could do is POST to any TLS endpoint on the internet. The
  application-layer boundary does not constrain code that has replaced the application.

The two controls that would actually change that — AWS Network Firewall with TLS inspection, or an
egress proxy fleet — are **excluded on purpose**: each is another data path to run, patch and be
paged about, which is the wrong trade for a solo-founder platform at this stage.

The one narrowing that adds no fleet is **Route 53 Resolver DNS Firewall**, and it is built and
**off** (`pendingApproval.dnsFirewall`). Turned on, it associates a rule group with the VPC that
ALLOWs the domains in `config/environments.ts → DNS_FIREWALL_ALLOWED_DOMAINS`
(`googleapis.com`, `*.googleapis.com`, `oauth2.googleapis.com`, `amazonaws.com`, `*.amazonaws.com`)
and BLOCKs everything else with `NXDOMAIN`. Rule order is the control: allow at priority 100, block
at 200. Enabling it is a one-line config diff, not new construct code.

Its limit, so nobody turns it on and believes more than it delivers: **it filters name resolution,
not routing.** Code that dials a hardcoded IP never asks the resolver, and a name resolved before an
allowlist change stays cached for its TTL. It raises the cost of casual exfiltration and makes a
novel destination visible in resolver query logs; it is not a containment boundary.

### KMS — two keys, and the second earns its place

- **Token vault CMK** — the application wraps per-connected-account data keys with it. Every call
  must carry `purpose=xaviour-token-vault` **and** an `accountRef`, on both the key policy and the
  identity policy, so neither alone is enough.
- **Data CMK** — RDS storage, Secrets Manager, CloudWatch log groups. Broad AWS service use, so a
  much wider policy — which is exactly why it must not be the key protecting tokens.

#### Neither key policy delegates to IAM

CDK's default key policy is `Allow kms:* to arn:aws:iam::<account>:root`. That does **not** mean
"only this account" — it means *authorization for this key is delegated to IAM*. In an account
shared with an unrelated workload, that hands token-vault ciphertext to every principal holding
`kms:Decrypt` on `*`: an admin, a broad CI role that is not ours, a break-glass user. Both keys
therefore carry an explicit `PolicyDocument`:

| Statement | Principal | What it may do |
|---|---|---|
| `RootKeyAdministrationOnly` (both keys) | account root | Administer the key: `Describe*`, `Enable*`, `List*`, `Put*`, `Update*`, `Revoke*`, `Disable*`, `Get*`, `Delete*`, `ScheduleKeyDeletion`, `CancelKeyDeletion`, `TagResource`, `UntagResource`, `CreateAlias`. **No `Encrypt`, `Decrypt`, `ReEncrypt*` or `GenerateDataKey*`.** |
| `AppTaskRoleTokenVaultUseOnly` (token vault) | application task role | `Encrypt`, `Decrypt`, `GenerateDataKey`, `DescribeKey`, only under the mandatory encryption context |
| `CloudWatchLogsUse` (data) | `logs.eu-west-1.amazonaws.com` | Encrypt/decrypt log data, pinned by encryption context to log groups in this account and region |
| `XaviourTaskRolesReadSecretsOnly` (data) | application + migration task roles | `Decrypt`, `DescribeKey`, and only when `kms:ViaService` is Secrets Manager |
| `DeploymentPrincipalCreateEncryptedResources` (data) | the named deploy principal, **if one is supplied** | The actions CloudFormation performs at create time, and only via Secrets Manager and RDS |

`kms:PutKeyPolicy` stays on the root statement because KMS refuses a policy that could lock the
account out of changing it. `kms:Create*` is deliberately **not** used, which is the one deviation
from the conventional AWS "key administrator" block: `kms:Create*` covers `kms:CreateGrant`, and a
grant is exactly how a key administrator turns administration back into decryption. `CreateAlias` is
named directly instead, and the `CreateGrant` that RDS legitimately needs is granted to the named
deployment principal through `kms:ViaService`.

One implementation note that looks like a trick and is not: constructs that take an `encryptionKey`
are handed `SecurityStack.dataKeyHandle`, an imported handle to the same key, **not** the key
object. `new sm.Secret({ encryptionKey })` calls `grantEncryptDecrypt()` with the *account root* as
principal and appends it to the key policy — silently restoring part of the delegation above. An
imported handle has no policy document, so that grant becomes a no-op and the key policy stays what
`lib/security-stack.ts` says it is. The cost is stated in the code: any future `grant…()` against
that handle also does nothing, so every consumer of the data key is granted explicitly.

### Secrets — resource policies, and why they use `Deny`

Identity policies alone do not protect a secret in a shared account. Secrets Manager evaluates the
**union** of identity and resource policy, so a co-tenant principal whose IAM policy says
`secretsmanager:GetSecretValue` on `*` reads the schema-owner credential regardless of how narrow
our own grants are. **`Deny` is the only construct in IAM that subtracts**, so it is the only
mechanism that can exclude an identity-policy holder we do not own. That is an argument about how
IAM evaluates, not a change of this project's preference for explicit least privilege — the *allow*
side of every secret is still the narrow, named identity policy.

Each of the three secrets therefore carries a resource policy that denies `GetSecretValue` and
`BatchGetSecretValue` unless `aws:PrincipalArn` is in its allowed set, with `BlockPublicPolicy` on:

| Secret | Allowed to read |
|---|---|
| `xaviour/<env>/app/runtime` | application task role (+ deploy principal, if supplied) |
| `xaviour/<env>/db/runtime` | application task role (+ deploy principal) |
| `xaviour/<env>/db/master` | **migration task role only** (+ deploy principal) |

The last row is the credential split asserted on the *other* side of the evaluation: widening the
application role's identity policy later still would not let the request-serving path read the login
that bypasses RLS.

**Encryption context is written to CloudTrail in cleartext.** It therefore carries no Google email,
no Google `sub`, no PII and no content. `accountRef` is our own opaque internal UUID, and that is
**enforced, not documented**: the key policy pins the value with
`StringLike: "????????-????-????-????-????????????"`. An email address contains an `@`; a Google
`sub` is 21 digits with no dashes. KMS rejects both before they can reach an audit record.

> **Application contract:** `accountRef` must be the internal UUID primary key for a connected
> account. If the application ever passes a non-UUID identifier, KMS will refuse the call.

### Data — RDS PostgreSQL 17

Dedicated instance, private isolated subnets, `PubliclyAccessible=false`, gp3, encrypted with the
data CMK, deletion protection on, `RETAIN` on both delete and replace, automated backups with
`copyTagsToSnapshot` (an untagged snapshot is unattributable on a shared bill), storage autoscaling
with a bounded ceiling, pinned CA certificate.

TLS is enforced at **both** ends: `rds.force_ssl=1` at the engine, and the application connects with
`sslmode=verify-full` (passed as `DATABASE_SSL_MODE`) — `force_ssl` guarantees encryption, not
identity. `log_connections`/`log_disconnections` are on because the logs now go somewhere with a
retention period.

Engine logs are exported to CloudWatch, and **the log group is declared here rather than left to
RDS**. RDS creates `/aws/rds/instance/<id>/postgresql` on first export with no retention (kept
forever, billed forever) and the AWS-owned key. Declaring it first is the only way to set retention
and a CMK in IaC — and it avoids CDK's `cloudwatchLogsRetention` prop, which deploys a
custom-resource Lambda holding `logs:PutRetentionPolicy` on every log group in the account.

Single-AZ is acceptable for Early Access; **Multi-AZ is the documented upgrade** (`multiAz: true` in
`config/environments.ts`).

**The proven local model is preserved, and the infrastructure makes it enforceable.** There are two
database logins, not one:

| Secret | Role | Read by |
|---|---|---|
| `xaviour/<env>/db/master` | Schema owner. Owns tables, and **bypasses RLS where migrations require it** — deliberate and stated plainly. | The migration task role **only** |
| `xaviour/<env>/db/runtime` | Application login: `NOBYPASSRLS`, no DDL, transaction-local tenant context | The application task role **only** |

RLS `ENABLED` + `FORCED` on tenant tables and composite tenant-safe FKs are the migration's job, not
CDK's. What CDK guarantees is that **the request-serving path holds no credential that can bypass
RLS** — asserted by `data-protection.test.ts`. The runtime secret is created empty and populated out
of band after the first migration creates the role.

### Compute

Private subnets, `assignPublicIp: false`, ingress from the ALB only. Immutable image tag or
`sha256:` digest — synth **fails** without one, and fails again if the tag is `latest`, `main`,
`master`, `develop`, `staging`, `prod` or `production`. Containers run as **uid 1001, not root**,
on a read-only root filesystem with an ephemeral `/tmp` volume for Next.js scratch; customer
communication is never written to task-local disk.

Deployment circuit breaker with automatic rollback. **One** task to start, with CPU target-tracking
autoscaling configured at 1→N so scaling out is a number in config rather than new infrastructure
written during an incident. ECS Exec is off until there is an audit trail saying who used it.

ALB: internet-facing, `dropInvalidHeaderFields`, HTTP→HTTPS permanent redirect,
`SslPolicy.RECOMMENDED_TLS` (TLS 1.3 with a 1.2 floor), deletion protection in prod.

### Three IAM roles, and the application role is deliberately the weakest

| Role | Can | Cannot |
|---|---|---|
| **Execution** (`Compute`) | Pull from the imported ECR repository; create and write its log stream | Touch any secret, any key, any data. No secret injection is granted — the app fetches secrets at runtime with the *task* role, which keeps secret access on the identity that is accountable for it rather than the one CI can reach |
| **Application** (`Security`) | Token-vault KMS use *under the mandatory encryption context*; read the app secret and the runtime DB secret by ARN; invoke approved Bedrock models; send from the verified SES identity | **Run migrations.** It cannot read the schema-owner credential at all |
| **Migration** (`Security`) | Read the schema-owner credential | Reach the token vault, Bedrock, or the application secret |

No `AdministratorAccess`, no `PowerUserAccess`, no AWS-managed broad policies, and **no wildcard
`Resource`** except `ecr:GetAuthorizationToken`, which AWS provides in no other form. Every one of
those is asserted by `compute-exposure.test.ts`.

**All three trust `ecs-tasks.amazonaws.com` only for tasks in the Xaviour cluster.** The condition
is `StringEquals aws:SourceAccount` **and**
`ArnLike aws:SourceArn = arn:aws:ecs:eu-west-1:<account>:task/xaviour-<env>-cluster/*`.
`aws:SourceAccount` alone was the guard, and in this account it guards nothing: the other workload
runs ECS here too, so a principal able to `RegisterTaskDefinition` and `RunTask` over there, holding
`iam:PassRole` for one of these roles, could start a task in *their* cluster that assumes the
Xaviour application role and decrypts the token vault. The ARN is built from config
(`config/naming.ts → ecsClusterTaskArn`) rather than from the cluster object, because the cluster
lives in the compute stack and the two task roles live in the security stack — deriving it from the
object would make each stack need the other's outputs. It assumes the long ECS ARN format (the only
format for resources created since 2021); an account opted out of it would produce task ARNs with no
cluster segment, and this condition would then refuse every `AssumeRole` rather than allow too much.

Bedrock is scoped to `arn:aws:bedrock:eu-west-1::foundation-model/anthropic.claude-*` — a
vendor-and-family prefix inside this region, not `Resource: "*"`. **Cross-region inference profiles
are deliberately not granted**: they route inference to other regions, which is exactly what the
eu-west-1-only rule exists to prevent. Pin exact model ids in
`config/environments.ts → bedrockModelIdPatterns` once the model choice is locked.

## S3

**No bucket is created.** The only code path that can create one is the `albAccessLogs` toggle,
which is **off**.

*Purpose, if it is ever turned on:* ALB access logs are the sole record of who called the public
endpoint and are not reconstructable after the fact. The bucket is defined with Block Public Access
all-on, `BUCKET_OWNER_ENFORCED` (ACLs disabled), SSE-S3 (ALB log delivery does not support a CMK),
`enforceSSL` (HTTPS-only bucket policy), versioning, a 90-day expiry with 30-day non-current version
expiry and a 7-day incomplete-multipart abort, `RETAIN`, and no public principals. Turning it on is
a cost decision, not a code change.

## Tags

Every taggable resource carries all six mandatory tags — `Project=Xaviour`, `Environment`,
`Owner`, `CostCenter`, `ManagedBy=CDK`, `DataClassification` — applied at stack scope and asserted
by `governance.test.ts`. On a shared account this is not bookkeeping: `Project=Xaviour` is what
turns the bill, a console listing and an access review into filterable views instead of a reading
exercise. `Owner` is a team handle, never a personal email address.

## What the tests assert

`npm test` compiles and runs the `node:test` suites in `test/` (134 tests) against the **synthesized
CloudFormation**, not the construct objects — the template is what CloudFormation acts on, so a
property a construct sets but does not emit would pass a construct-level check and still ship the
wrong thing.

- **`guardrails`** — the co-tenant region is refused *by name, with a message that says why*; every other
  region is refused; an environment-agnostic stack is refused; a `XaviourStack` cannot be
  constructed outside eu-west-1; a stack whose config and target region disagree is refused; **the
  Aspect catches a plain `cdk.Stack` that skipped the base class**; the post-synth scan catches a
  co-tenant region string and a co-tenant resource name in an otherwise-legal eu-west-1 template; account-id
  resolution prefers context over env var, rejects malformed ids and the reserved placeholder; a
  cross-region certificate ARN is refused.
- **`network-isolation`** — no security group anywhere lets `0.0.0.0/0` or `::/0` reach 5432;
  database ingress comes from security groups only, never a CIDR (a "temporary" office IP fails
  too); no group allows unrestricted outbound; the database originates nothing; the data subnets'
  route tables carry no route out; no non-public subnet auto-assigns a public IP.
- **`data-protection`** — RDS is private, protected, gp3, CMK-encrypted, `Retain`/`Retain`,
  PostgreSQL 17, backups retained, tags copied to snapshots, storage autoscaling; `rds.force_ssl=1`
  and connection logging; engine logs exported with explicit retention; exactly two CMKs, both
  rotating and retained; **no key policy grants any cryptographic action to the account root or to
  `*`**, while the root statement still keeps the administration rights KMS requires; every
  cryptographic grant on the data key names a Xaviour role or a service and is bounded by
  `kms:ViaService` or an encryption context; the token-vault key policy pins `purpose` **and** a
  UUID-shaped `accountRef`; **every secret carries a resource policy that denies reads from outside
  its allowed set**, with `BlockPublicPolicy` on, and the master credential's allowed set contains
  the migration role and not the application role; **the application role cannot read the
  schema-owner credential**; the migration role has no path to the token vault or to Bedrock; both
  DB secrets exist as separate resources; every secret uses a CMK; no template embeds a literal
  secret value.
- **`compute-exposure`** — no public task IP; no ECS Exec; the service starts at one task with a
  scalable target that allows 1→N; **zero ECR repositories, hosted zones or certificates are
  created**; the imported zone is actually used; containers are non-root, read-only-root and pinned
  to the supplied tag; no wildcard `Resource` except `ecr:GetAuthorizationToken`; no AWS-managed
  broad policy; serving/migrating/image-pulling use three distinct roles; the ALB drops invalid
  headers, redirects 80→443, and its TLS policy names neither TLS 1.0 nor 1.1.
- **`least-privilege`** — the application role holds no wildcard action, no wildcard resource and no
  managed policy; three roles with three different policy documents; the application role has no
  indirect route to a migration (`ecs:RunTask`, `iam:PassRole`, `sts:AssumeRole`, `rds:`); the
  execution role can only pull the image and write logs; **every one of the three task roles trusts
  ECS only for tasks in the Xaviour cluster** (`aws:SourceArn`, not `aws:SourceAccount` alone) and
  the cluster it pins to is the one this app actually creates.
- **`optional-controls`** — the cost-gated paths are synthesized in a second assembly and inspected,
  rather than being green because the default renders nothing: the one S3 bucket this app can create
  is hardened; flow logs declare a retention; and the **DNS firewall is off in both config and
  template by default**, and when enabled allows exactly the configured domains, blocks everything
  else at a lower priority, and associates the rule group with this app's VPC.
- **`governance`** — all six mandatory tags everywhere; `Project=Xaviour` and `ManagedBy=CDK` on
  every taggable resource; **zero** AWS context lookups; every stack names a concrete account and
  eu-west-1, and **all environments resolve to the same account** (the single-account decision,
  asserted rather than assumed); each environment gets its four stacks; the VPC CIDRs do not
  overlap; **no physical resource name is shared between environments**; every physical name carries
  the project prefix; a bare synth produces prod only; and nothing outside the approved V1 scope
  exists — no SQS, EventBridge, SNS, ElastiCache, OpenSearch, CloudFront, EKS, Network Firewall,
  S3 bucket, or Lambda (a Lambda would mean an un-reviewed CDK custom resource crept in).

## Commands

```bash
npm install
npm run typecheck
npm test

# Offline review — no credentials needed
npx cdk ls    -c imageTag=<sha>
npx cdk synth -c imageTag=<sha>

# With the real inputs
npx cdk synth -c accountId=<12-digit-id> \
              -c imageTag=<sha> \
              -c certificateArn=<existing eu-west-1 ACM ARN> \
              -c hostedZoneId=<existing xaviour.ai zone id>

# Include the (unbuilt) staging shape
npx cdk synth -c imageTag=<sha> -c environments=prod,staging
```

All of these run with no AWS credentials. `npx cdk synth` calling AWS would be a bug — the
`governance` suite fails if a context lookup is ever introduced.

Note on availability zones: `ec2.Vpc` reads the stack's AZs during construction even when an explicit
list is supplied, which normally triggers the availability-zone context provider (live credentials, a
machine-specific `cdk.context.json`). `bin/platform.ts` seeds that context up front from
`config/environments.ts` instead — the same mechanism `cdk.context.json` uses, except the values are
in version control and identical on every machine.

`cdk.json` sets `@aws-cdk/core:defaultCrossStackReferences: "strong"`. That is an explicit lock-in of
CDK's current behaviour rather than a change: without it, every synth prints a recommendation, and a
warning on every run trains people to ignore warnings.

## Deliberately not built

Because it was not in the approved V1, or because it belongs somewhere other than a workload CDK app:

- **AWS Organizations, OUs, SCPs, Control Tower, IAM Identity Center, a landing zone** — explicitly
  decided against. Single account, deliberately.
- **Any change to the co-tenant workload or its identities** — out of scope, permanently.
- **SQS, EventBridge, workers, Pub/Sub** — not in this phase. Neither is Redis, OpenSearch,
  CloudFront, Kubernetes, or interface-endpoint sprawl.
- **AWS Network Firewall and an egress proxy fleet** — explicitly excluded. Both are the "real"
  answer to unrestricted HTTPS egress and both add a data path to run, patch and be paged about. The
  honest statement about what egress does and does not constrain is in *Network* above, and the
  no-fleet narrowing (DNS Firewall) is built and off.
- **Any S3 bucket** — see *S3* above. The one code path is off.
- **Multi-AZ RDS, read replicas, RDS Proxy, Performance Insights, IAM database authentication** —
  cost or scope not approved. Multi-AZ is a one-line config change when it is.
- **Secrets rotation** — the secrets are placeholders written out of band. Rotation is a decision
  about the application's reconnection behaviour, not an infrastructure default.
- **SES domain identity, DKIM, production-access request** — already exist and are verified.
  Referenced as an ARN, never managed here.
- **Route 53 hosted zone, ACM certificate, ECR repository** — already exist. Imported. Creating a
  second of any of them is treated as a defect and asserted against.
- **GuardDuty, Security Hub, AWS Config, Access Analyzer, CloudTrail** — account-baseline services.
  They belong in a per-account baseline, not in the product app, and the existing trail belongs to
  the other workload.
- **CI/CD, GitHub OIDC roles** — there is no pipeline yet. Scaffolding unused roles is how the
  legacy `XaviourCi` roles came to exist and never be assumed.
- **`restrictDefaultSecurityGroup`** — left `false`. Setting it true makes CDK deploy a
  custom-resource Lambda whose only job is to strip the default group's rules. Nothing is ever
  placed in the default group, so the choice is between that Lambda, a one-time manual revoke, or an
  AWS Config remediation rule — and the "no Lambda" governance test currently holds that line.

## Open questions before first deploy

1. **`/api/health` does not exist yet.** It is the ALB health-check path. Without it the service
   never reaches steady state on first deploy.
2. **Verify the engine version is offered.**
   `aws rds describe-db-engine-versions --engine postgres --region eu-west-1` — the pin is
   `VER_17_6`.
3. **Confirm the certificate's SANs actually cover `app.xaviour.ai`** before passing its ARN. The
   CDK source that created it requested `xaviour.ai` + `*.xaviour.ai`, which should cover it — but
   "should" is not "verified".
4. **Confirm the image runs as uid 1001** (`config/environments.ts → service.runAsUser`). A uid with
   no matching entry in the image starts but cannot read its own application files.
5. **Confirm `accountRef` is a UUID** in the application's token-vault calls. The key policy will
   reject anything else, by design.
6. **Cross-stack exports.** Passing the VPC and keys between stacks creates CloudFormation exports,
   which cannot be deleted while in use. Standard and correct, but it makes a later network change a
   two-step deploy.
7. **Name the deploying principal.** `-c deploymentPrincipalArn=<the IAM role or user running
   `cdk deploy`>`. Without it the data CMK and the secret resource policies name only the Xaviour
   task roles, and CloudFormation is refused when it creates the CMK-encrypted secrets and the
   encrypted RDS instance. This is the deliberate cost of removing the account-root delegation; the
   synth warning names it.
8. **RDS log-group pre-creation.** Declaring `/aws/rds/instance/<id>/postgresql` ourselves is the
   documented way to control retention and encryption, but it has not been observed on a real
   deploy in this account. If RDS declines to publish into it, the fallback is to drop the log group
   and set retention out of band — the loss is DB log retention, not an outage.

## Dependencies

`aws-cdk-lib 2.265.0`, `constructs 10.8.1`, `aws-cdk 2.1136.0`, `typescript 5.9.3`,
`@types/node 22.20.1` — the exact versions already installed and running in `infra/`. The lockfile
was copied from `infra/package-lock.json` so the integrity hashes are the ones already vetted there;
**no new package or version enters the repo through this directory.**
