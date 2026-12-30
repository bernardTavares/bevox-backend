/**
 * Test fixture — what the agent harness proposes for the agenda, with the
 * field names of its own tools.
 *
 * `HARNESS_AGENDA_TOOLS` is a copy, by hand, of the parameters of the
 * harness's three tools that write an appointment, as its repository declares
 * them at commit 6c48dd1:
 *
 *   - `src/skills-builtin/calendar/create-appointment/manifest.yaml`
 *   - `src/skills-builtin/calendar/reschedule-appointment/manifest.yaml`
 *   - `src/skills-builtin/calendar/cancel-appointment/manifest.yaml`
 *
 * and the matching `src/tools/calendar/*.mutation.ts`. In the modes that wait
 * for approval a tool returns its parameters untouched as the proposal's
 * `params` (`src/tools/_shared/mutation-tool.ts`, `executeOrPropose`): the
 * harness does not check them against the manifest there, so what a model
 * left out, or wrote in another form, arrives as it was written. The key of a
 * proposal is a sha256 in hexadecimal.
 *
 * When the harness changes a tool's parameters, this copy changes with it and
 * the tests that read it say what the backend no longer understands.
 *
 * Every value below is synthetic.
 */
import { createHash } from "node:crypto";

export interface HarnessToolParameters {
  /** The names the manifest lists under `required`. */
  required: readonly string[];
  /** The names the manifest declares and does not require. */
  optional: readonly string[];
}

export const HARNESS_AGENDA_TOOLS = {
  "create-appointment": {
    required: ["calendar_id", "service_id", "customer_name", "date", "start_time"],
    optional: ["member_id", "customer_phone"],
  },
  "reschedule-appointment": {
    required: ["appointment_id", "new_date", "new_start_time"],
    optional: [],
  },
  "cancel-appointment": {
    required: ["appointment_id"],
    optional: ["reason"],
  },
} as const satisfies Record<string, HarnessToolParameters>;

export type HarnessAgendaTool = keyof typeof HARNESS_AGENDA_TOOLS;

export interface HarnessProposal {
  action: HarnessAgendaTool;
  params: Record<string, unknown>;
  idempotency_key: string;
}

/** A key as the harness derives one: 64 hexadecimal characters, the same for the same proposal. */
export function harnessKey(action: string, params: Record<string, unknown>, lineage = "x"): string {
  const canonical = JSON.stringify(
    Object.keys(params)
      .sort()
      .map((name) => [name, params[name]]),
  );
  return createHash("sha256").update(`${lineage}:0:${action}:${canonical}`).digest("hex");
}

/** A proposal of `action` with these parameters and the key that goes with them. */
export function harnessProposal(
  action: HarnessAgendaTool,
  params: Record<string, unknown>,
  lineage?: string,
): HarnessProposal {
  return { action, params, idempotency_key: harnessKey(action, params, lineage) };
}

/** Every way of leaving out the optional names of a tool: none, each, all. */
export function optionalSubsets(action: HarnessAgendaTool): string[][] {
  const names: readonly string[] = HARNESS_AGENDA_TOOLS[action].optional;
  const subsets: string[][] = [[]];
  for (const name of names) {
    for (const subset of [...subsets]) subsets.push([...subset, name]);
  }
  return subsets;
}

/** The same parameters without the names given. */
export function without(
  params: Record<string, unknown>,
  names: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(params).filter(([name]) => !names.includes(name)));
}

/** What the model may write in `customer_name` and `customer_phone`: never the booking's. */
export const WRITTEN_BY_THE_MODEL = {
  customer_name: "Name Written By The Model",
  customer_phone: "+5500000000000",
} as const;

/** A full `create-appointment`, every name of the manifest present. */
export function createAppointmentParams(ids: {
  calendarId: string;
  serviceId: string;
  memberId: string;
  date: string;
  startTime: string;
}): Record<string, unknown> {
  return {
    calendar_id: ids.calendarId,
    service_id: ids.serviceId,
    member_id: ids.memberId,
    customer_name: WRITTEN_BY_THE_MODEL.customer_name,
    customer_phone: WRITTEN_BY_THE_MODEL.customer_phone,
    date: ids.date,
    start_time: ids.startTime,
  };
}

/** A full `reschedule-appointment`. */
export function rescheduleAppointmentParams(ids: {
  appointmentId: string;
  newDate: string;
  newStartTime: string;
}): Record<string, unknown> {
  return {
    appointment_id: ids.appointmentId,
    new_date: ids.newDate,
    new_start_time: ids.newStartTime,
  };
}

/** A full `cancel-appointment`. */
export function cancelAppointmentParams(ids: { appointmentId: string }): Record<string, unknown> {
  return { appointment_id: ids.appointmentId, reason: "the customer asked" };
}
