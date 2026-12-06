/*
 * XaviourDb — ONE PostgreSQL 16 instance shared by DEV and PROD.
 *
 * ARCHITECTURE NOTE (intentional early-stage cost optimisation):
 * For the landing/early-access phase both environments live on a single
 * t4g.micro instance as two logically isolated databases — xaviour_dev and
 * xaviour_prod — with separate PostgreSQL application roles and separate
 * Secrets Manager credentials. DEV credentials can connect only to
 * xaviour_dev; PROD credentials only to xaviour_prod (enforced in
 * db-bootstrap.js via REVOKE CONNECT FROM PUBLIC + per-role GRANT CONNECT).
 * Before Xaviour stores real production communication/user data, PROD will
 * be migrated to a dedicated RDS instance.
 *
 * The instance stays private: NEW private DB subnets (no internet route),
 * PubliclyAccessible=false, encrypted at rest, ingress only from the two
 * service security groups on 5432. Because PROD data lives here, the
 * instance carries prod-grade protection (deletion protection, 7-day
 * backups, RETAIN).
 */
import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as rds from "aws-cdk-lib/aws-rds";
import * as sm from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";
import { XaviourBase } from "./base";

export class XaviourDb extends cdk.Stack {
  readonly instance: rds.DatabaseInstance;
  /** Master credentials — used ONLY by the one-off db-bootstrap task, never by the apps. */
  readonly masterSecret: sm.ISecret;
  /** Per-environment application credentials; each can reach only its own database. */
  readonly appSecrets: Record<"dev" | "prod", sm.ISecret>;

  constructor(scope: Construct, id: string, base: XaviourBase, props: cdk.StackProps) {
    super(scope, id, props);

    const subnetGroup = new rds.SubnetGroup(this, "DbSubnets", {
      description: "Xaviour private DB subnets (no internet route)",
      vpc: base.vpc,
      subnetGroupName: "xaviour-db-private",
      vpcSubnets: {
        subnets: base.dbSubnetIds.map((sid, i) =>
          ec2.Subnet.fromSubnetAttributes(this, `Imported${i}`, { subnetId: sid, availabilityZone: ["eu-west-1a", "eu-west-1b"][i]! })),
      },
    });

    this.instance = new rds.DatabaseInstance(this, "Db", {
      instanceIdentifier: "xaviour-db",
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      vpc: base.vpc,
      subnetGroup,
      // Both env service SGs may reach 5432; env isolation is at the PostgreSQL role level.
      securityGroups: [base.dbSg.dev, base.dbSg.prod],
      publiclyAccessible: false, // explicit per approval — also enforced by the subnets having no route out
      multiAz: false,
      allocatedStorage: 20,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      // No databaseName: bootstrap creates xaviour_dev + xaviour_prod explicitly.
      credentials: rds.Credentials.fromGeneratedSecret("xaviour_master", { secretName: "xaviour/master/db" }),
      backupRetention: cdk.Duration.days(7), // prod data lives here → prod-grade settings
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      cloudwatchLogsExports: ["postgresql"],
      autoMinorVersionUpgrade: true,
      allowMajorVersionUpgrade: false,
    });
    this.masterSecret = this.instance.secret!;

    // App credentials: same JSON shape the server already parses ({username,
    // password, host, port, dbname}). dbname is EXPLICIT so the app can verify
    // it matches its environment and never falls back to the wrong database.
    const mkAppSecret = (env: "dev" | "prod") =>
      new sm.Secret(this, `AppSecret${env === "dev" ? "Dev" : "Prod"}`, {
        secretName: `xaviour/${env}/db`,
        description: `Xaviour ${env} app role — CONNECT only to xaviour_${env}`,
        generateSecretString: {
          secretStringTemplate: JSON.stringify({
            engine: "postgres",
            username: `xaviour_${env}`,
            dbname: `xaviour_${env}`,
            host: this.instance.dbInstanceEndpointAddress,
            port: "5432",
          }),
          generateStringKey: "password",
          excludeCharacters: " \"'@/\\", // keep passwords safe for JSON + connection strings
          passwordLength: 32,
        },
      });
    this.appSecrets = { dev: mkAppSecret("dev"), prod: mkAppSecret("prod") };

    new cdk.CfnOutput(this, "Endpoint", { value: this.instance.dbInstanceEndpointAddress });
  }
}
