/**
 * Service — the FAQ starter sets, kept by Bevox's staff: the list, the read
 * of one set, a creation and a change. Applying a set to an organization is
 * not here.
 *
 * A creation and a change are recorded in `faq_starter_set_changes` (who,
 * when, why, and the set's fields with its items before and after), not in
 * the audit trail: the audit trail belongs to an organization, and a starter
 * set belongs to the platform. Nothing here touches an organization.
 *
 *  - A change carries the revision the caller read (`base_revision`); any
 *    other is 409 `FAQ_VERSION_CONFLICT` with `details.current_revision`.
 *    A change whose fields and items are what the set already has writes
 *    nothing and answers the set as it is. Otherwise the set, its items
 *    when `items` came (the whole list is replaced) and the log row are
 *    written in one transaction, and the revision steps by one.
 *  - There is no deletion: a set is turned off with `active: false`.
 */

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  deleteStarterSetItems,
  type FaqStarterSetItemRow,
  type FaqStarterSetRow,
  getStarterSet as readStarterSet,
  insertStarterSet,
  insertStarterSetChange,
  insertStarterSetItems,
  listStarterSetItems,
  listStarterSetsPage,
  type StarterSetDbOrTx,
  updateStarterSet as writeStarterSet,
} from "./starter-sets.repository.js";
import {
  type FaqStarterSetFields,
  type FaqStarterSetItemFields,
  readStarterSetItems,
  starterSetChanges,
  starterSetSnapshot,
} from "./starter-sets-policy.js";
import {
  type FaqStarterSetCreateRequest,
  type FaqStarterSetListQuery,
  type FaqStarterSetUpdateRequest,
  type StaffFaqStarterSet,
  type StaffFaqStarterSetPage,
  toStaffFaqStarterSet,
  toStaffFaqStarterSetPage,
} from "./starter-sets.schemas.js";

type Row = Record<string, unknown>;

function fieldsOf(row: FaqStarterSetRow): FaqStarterSetFields {
  return {
    name: row.name,
    niche: row.niche,
    language: row.language,
    description: row.description,
    active: row.active,
  };
}

function itemFieldsOf(row: FaqStarterSetItemRow): FaqStarterSetItemFields {
  return {
    position: Number(row.position),
    question: row.question,
    answer: row.answer,
    category: row.category,
    keywords: [...row.keywords],
    sensitive: row.sensitive,
  };
}

function answerOf(row: FaqStarterSetRow, items: readonly FaqStarterSetItemFields[]) {
  return toStaffFaqStarterSet(row as unknown as Row, items as unknown as Row[]);
}

/** A page of sets, by name, with how many items each has; no items. */
export async function listStarterSets(
  query: FaqStarterSetListQuery,
  page: number,
  perPage: number,
): Promise<StaffFaqStarterSetPage> {
  const { rows, total } = await listStarterSetsPage(
    getDb(),
    { active: query.active, niche: query.niche },
    page,
    perPage,
  );
  return toStaffFaqStarterSetPage(rows as unknown as Row[], page, perPage, total);
}

async function mustRead(
  db: StarterSetDbOrTx,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<FaqStarterSetRow> {
  const row = await readStarterSet(db, id, options);
  if (!row) throw errors.notFound("FaqStarterSet", id);
  return row;
}

/** One set with its items, by position. 404 for an unknown set. */
export async function getStarterSet(id: string): Promise<StaffFaqStarterSet> {
  const db = getDb();
  const row = await mustRead(db, id);
  const items = (await listStarterSetItems(db, id)).map(itemFieldsOf);
  return answerOf(row, items);
}

/**
 * Creates a set with its items (in the order given) and its `created` log
 * row, in one transaction. Nothing is written when an item is refused.
 */
export async function createStarterSet(
  body: FaqStarterSetCreateRequest,
  actorStaffId: string,
): Promise<StaffFaqStarterSet> {
  const items = readStarterSetItems(body.items, env().FAQ_IMPORT_MAX_ITEMS);
  const fields: FaqStarterSetFields = {
    name: body.name,
    niche: body.niche,
    language: body.language,
    description: body.description ?? "",
    active: body.active ?? true,
  };

  return getDb().transaction(async (tx) => {
    const at = new Date();
    const id = uuidv7();
    const row = await insertStarterSet(tx, { id, fields, actorStaffId, at });
    await insertStarterSetItems(tx, id, items);
    const stored = items.map((item) => itemFieldsOf(item));
    await insertStarterSetChange(tx, {
      setId: id,
      action: "created",
      actorStaffId,
      reason: body.reason,
      before: null,
      after: starterSetSnapshot(Number(row.revision), fields, stored),
      at,
    });
    return answerOf(row, stored);
  });
}

/**
 * Changes a set; see the header of this file. 404 for an unknown set, 409
 * for a stale `base_revision`, 400 for a refused item.
 */
export async function updateStarterSet(
  id: string,
  body: FaqStarterSetUpdateRequest,
  actorStaffId: string,
): Promise<StaffFaqStarterSet> {
  const newItems =
    body.items === undefined
      ? undefined
      : readStarterSetItems(body.items, env().FAQ_IMPORT_MAX_ITEMS);

  return getDb().transaction(async (tx) => {
    const row = await mustRead(tx, id, { forUpdate: true });
    const revision = Number(row.revision);
    if (body.base_revision !== revision) {
      throw errors.faqStarterSetVersionConflict(id, revision);
    }

    const before = fieldsOf(row);
    const currentItems = (await listStarterSetItems(tx, id)).map(itemFieldsOf);
    const nextItems = newItems?.map((item) => itemFieldsOf(item));
    const changes = starterSetChanges(
      { fields: before, items: currentItems },
      {
        name: body.name,
        niche: body.niche,
        language: body.language,
        description: body.description,
        active: body.active,
        ...(nextItems === undefined ? {} : { items: nextItems }),
      },
    );
    if (changes.fields.length === 0 && !changes.items) return answerOf(row, currentItems);

    const after: FaqStarterSetFields = {
      name: body.name ?? before.name,
      niche: body.niche ?? before.niche,
      language: body.language ?? before.language,
      description: body.description ?? before.description,
      active: body.active ?? before.active,
    };
    const at = new Date();
    const updated = await writeStarterSet(tx, { id, fields: after, actorStaffId, at });
    let afterItems = currentItems;
    if (changes.items && newItems !== undefined && nextItems !== undefined) {
      await deleteStarterSetItems(tx, id);
      await insertStarterSetItems(tx, id, newItems);
      afterItems = nextItems;
    }
    await insertStarterSetChange(tx, {
      setId: id,
      action: "updated",
      actorStaffId,
      reason: body.reason,
      before: starterSetSnapshot(revision, before, currentItems),
      after: starterSetSnapshot(Number(updated.revision), after, afterItems),
      at,
    });
    return answerOf(updated, afterItems);
  });
}
