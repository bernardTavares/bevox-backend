/**
 * Service layer — organizations module (PRD §10.1). organization_id native.
 *
 * The edits take an optional author. With one, the edit runs in a
 * transaction on the locked row and writes its audit event there
 * (`organization.updated`, `organization.settings_updated`,
 * `organization.onboarding_advanced`), with the fields before and after only
 * for what changed; an edit that changes nothing writes nothing. Without one
 * they behave as before and write no event. An edit of the organization may
 * also take a reason, recorded in its event (the staff routes give one).
 * Creating an organization and
 * changing its status are in `lifecycle.ts`.
 */

import { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";

import { changedFields, writeOrganizationAudit } from "./audit.js";
import type { OrganizationAuthor } from "./policy.js";
import {
  advanceOnboarding,
  ensureSettingsRow,
  getOnboarding,
  getOrganization,
  getSettings,
  invalidateOrganizationCache,
  listUsers,
  readOrganization,
  setOnboardingStage,
  updateOrganization,
  updateOrganizationFields,
  updateSettingsFields,
  upsertSettings,
  type OrganizationRow,
  type SettingsRow,
} from "./repository.js";
import type { OrganizationPatch, SettingsPatch } from "./schemas.js";

export async function fetchOrganization(id: string): Promise<OrganizationRow> {
  const org = await getOrganization(id);
  if (!org) throw errors.notFound("Organization", id);
  return org;
}

export async function patchOrganization(
  id: string,
  patch: OrganizationPatch,
  author?: OrganizationAuthor,
  reason?: string,
): Promise<OrganizationRow> {
  if (author) return patchOrganizationAudited(id, patch, author, reason);
  const existing = await getOrganization(id);
  if (!existing) throw errors.notFound("Organization", id);
  const updated = await updateOrganization(id, patch);
  if (!updated) throw errors.notFound("Organization", id);
  return updated;
}

export async function fetchSettings(orgId: string): Promise<SettingsRow> {
  const s = await getSettings(orgId);
  if (!s) {
    // 1:1 with organizations — materialize defaults lazily.
    const created = await upsertSettings(orgId, {});
    if (!created) throw errors.notFound("OrganizationSettings", orgId);
    return created;
  }
  return s;
}

export async function patchSettings(
  orgId: string,
  patch: SettingsPatch,
  author?: OrganizationAuthor,
): Promise<SettingsRow> {
  if (author) return patchSettingsAudited(orgId, patch, author);
  const s = await upsertSettings(orgId, patch);
  if (!s) throw errors.notFound("OrganizationSettings", orgId);
  return s;
}

export async function fetchUsers(orgId: string) {
  return { items: await listUsers(orgId) };
}

export async function fetchOnboarding(orgId: string): Promise<{ stage: string }> {
  const o = await getOnboarding(orgId);
  if (!o) throw errors.notFound("Organization", orgId);
  return o;
}

export async function advanceOnboardingStage(
  orgId: string,
  stage: string,
  author?: OrganizationAuthor,
): Promise<{ stage: string }> {
  if (author) return advanceOnboardingAudited(orgId, stage, author);
  const o = await advanceOnboarding(orgId, stage);
  if (!o) throw errors.notFound("Organization", orgId);
  return o;
}

// ---------------------------------------------------------------------------
// Audited edits (with an author)
// ---------------------------------------------------------------------------

async function patchOrganizationAudited(
  id: string,
  patch: OrganizationPatch,
  author: OrganizationAuthor,
  reason?: string,
): Promise<OrganizationRow> {
  const reasonText = typeof reason === "string" && reason.trim().length > 0 ? reason.trim() : null;
  const outcome = await getDb().transaction(async (tx) => {
    const current = await readOrganization(tx, id, { forUpdate: true });
    if (!current) throw errors.notFound("Organization", id);
    const diff = changedFields({ ...current }, patch);
    if (!diff.changed) return { organization: current, changed: false };
    const updated = await updateOrganizationFields(tx, id, diff.after as OrganizationPatch);
    if (!updated) throw errors.notFound("Organization", id);
    await writeOrganizationAudit(
      tx,
      {
        organizationId: id,
        action: "organization.updated",
        reason: reasonText,
        before: diff.before,
        after: diff.after,
      },
      author,
    );
    return { organization: updated, changed: true };
  });
  if (outcome.changed) await invalidateOrganizationCache(id);
  return outcome.organization;
}

async function patchSettingsAudited(
  orgId: string,
  patch: SettingsPatch,
  author: OrganizationAuthor,
): Promise<SettingsRow> {
  return getDb().transaction(async (tx) => {
    if (!(await readOrganization(tx, orgId))) throw errors.notFound("Organization", orgId);
    // 1:1 with organizations — materialize defaults, then lock the row.
    await ensureSettingsRow(tx, orgId);
    const current = await getSettings(orgId, tx, { forUpdate: true });
    if (!current) throw errors.notFound("OrganizationSettings", orgId);
    const diff = changedFields({ ...current }, patch);
    if (!diff.changed) return current;
    const updated = await updateSettingsFields(tx, orgId, diff.after as SettingsPatch);
    if (!updated) throw errors.notFound("OrganizationSettings", orgId);
    await writeOrganizationAudit(
      tx,
      {
        organizationId: orgId,
        action: "organization.settings_updated",
        before: diff.before,
        after: diff.after,
      },
      author,
    );
    return updated;
  });
}

async function advanceOnboardingAudited(
  orgId: string,
  stage: string,
  author: OrganizationAuthor,
): Promise<{ stage: string }> {
  const changed = await getDb().transaction(async (tx) => {
    const current = await readOrganization(tx, orgId, { forUpdate: true });
    if (!current) throw errors.notFound("Organization", orgId);
    if (current.onboarding_stage === stage) return false;
    await setOnboardingStage(tx, orgId, stage);
    await writeOrganizationAudit(
      tx,
      {
        organizationId: orgId,
        action: "organization.onboarding_advanced",
        before: { onboarding_stage: current.onboarding_stage },
        after: { onboarding_stage: stage },
      },
      author,
    );
    return true;
  });
  if (changed) await invalidateOrganizationCache(orgId);
  return { stage };
}
