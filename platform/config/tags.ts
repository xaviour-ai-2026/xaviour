/*
 * The mandatory tag set, applied at stack scope to every taggable resource.
 *
 * Why this is not optional: this AWS account is SHARED. It already carries an
 * unrelated workload, and neither side is consistently tagged today, so the only
 * way to attribute spend is to recognise resource names by eye. Every resource
 * this app creates is attributable from day one — `Project=Xaviour` alone turns
 * the bill, a console listing and an access review into filterable views instead
 * of a reading exercise.
 *
 * DataClassification earns its place operationally rather than financially: it
 * marks which environments hold real user mail metadata and OAuth tokens, so a
 * future backup, retention or access-review rule can select on it instead of on
 * a hand-maintained list.
 */
import { Tags } from "aws-cdk-lib";
import type { IConstruct } from "constructs";
import { PROJECT_TAG } from "./naming";
import type { PlatformEnvironment } from "./environments";

/** Asserted by the governance test — adding a key here without applying it fails the build. */
export const MANDATORY_TAG_KEYS = [
  "Project",
  "Environment",
  "Owner",
  "CostCenter",
  "ManagedBy",
  "DataClassification",
] as const;

export type MandatoryTagKey = (typeof MANDATORY_TAG_KEYS)[number];

export type MandatoryTags = Record<MandatoryTagKey, string>;

export function mandatoryTags(env: PlatformEnvironment): MandatoryTags {
  return {
    // The tag that separates Xaviour from the other workload in this account.
    Project: PROJECT_TAG,
    Environment: env.envName,
    // A team handle, never a personal email address — tags are readable by anyone with billing access.
    Owner: "xaviour-platform",
    CostCenter: `${PROJECT_TAG}-${env.envName}`,
    // Distinguishes CDK-managed resources from the legacy `infra/` app and from anything created by hand.
    ManagedBy: "CDK",
    DataClassification: env.dataClassification,
  };
}

/** Applied at stack scope so it reaches resources created inside L3 constructs too. */
export function applyMandatoryTags(scope: IConstruct, env: PlatformEnvironment): void {
  for (const [key, value] of Object.entries(mandatoryTags(env))) {
    Tags.of(scope).add(key, value);
  }
}
