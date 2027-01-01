/**
 * Contract test of the two areas where a customer waits for a person (the
 * answers the AI prepared and somebody approves, and the conversations that
 * wait for a person) in openapi/bevox-backend-v1.yaml, written before their
 * routes.
 *
 * It holds what must not drift while several people write the routes and the
 * screens from the contract:
 *
 *  - the list of routes, each with its method, its minimum role, its module,
 *    its answers and its refusals by code, and no other route under the two
 *    paths;
 *  - who the routes take: a Bevox login and a partner's person, never the
 *    role `professional_viewer`, and a partner key only to refuse it;
 *  - the personal data: a list carries no text and no whole phone; no answer
 *    carries what the AI proposed as the AI wrote it; the answer of a write
 *    carries no text; nothing a person types travels in an address;
 *  - every write says which last message the person saw;
 *  - every refusal has a code, and the tags say what may be done after each;
 *  - the older approval routes keep their bodies and their answers.
 *
 * Each module's own test, written with its routes, compares its route table
 * and its zod formats with the contract, as the team's and the FAQ's do.
 *
 * Text and regex only: the repository has no YAML parser dependency.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { components, paths } from "@/types/api.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const yaml = readFileSync(resolve(root, "openapi/bevox-backend-v1.yaml"), "utf8");
const yamlLines = yaml.split("\n");

const ORG = "/api/v1/organizations/{organization_id}";

type Module = "approvals" | "conversations";

interface WaitingRoute {
  method: "GET" | "POST";
  path: string;
  module: Module;
  /** The success status and the component it answers. */
  success: [status: "200" | "201", component: string];
  /** The component of the body: every write has one. */
  body?: string;
  /** The codes its 409 names, and no other. */
  conflicts: string[];
  /** It sends a message to the channel: 502 when the gateway does not answer. */
  sends: boolean;
}

/**
 * The routes of the two areas, one a line: the method, the path after the
 * organization's prefix, the module, the success status and its component,
 * and then what applies: `body=` the component of the body, `409=` the codes
 * of its conflicts, `sends` for a route that sends a message to the channel.
 * Every route asks the organization role `operator`.
 */
const SEND_CONFLICTS =
  "APPROVAL_BEING_DECIDED,APPROVAL_NOT_WAITING,APPROVAL_CONVERSATION_NOT_WITH_AI," +
  "APPROVAL_CONVERSATION_MOVED,MESSAGE_CANNOT_BE_SENT,APPROVAL_SEND_UNCONFIRMED," +
  "APPROVAL_ACTION_FAILED";

const TABLE = `
GET  /approvals                       approvals     200 ApprovalPage
GET  /approvals/summary               approvals     200 ApprovalCounts
GET  /approvals/{id}                  approvals     200 ApprovalDetail
POST /approvals/{id}/approve          approvals     200 ApprovalDecision        body=ApprovalApproveRequest 409=${SEND_CONFLICTS} sends
POST /approvals/{id}/edit             approvals     200 ApprovalDecision        body=ApprovalEditRequest 409=${SEND_CONFLICTS} sends
POST /approvals/{id}/reject           approvals     200 ApprovalRejection       body=ApprovalRejectRequest 409=APPROVAL_BEING_DECIDED,APPROVAL_NOT_WAITING,APPROVAL_CONVERSATION_MOVED
GET  /conversations/waiting           conversations 200 ConversationPage
GET  /conversations/summary           conversations 200 ConversationCounts
GET  /conversations/{id}              conversations 200 ConversationDetail
GET  /conversations/{id}/messages     conversations 200 ConversationMessagePage
POST /conversations/{id}/messages     conversations 201 ConversationMessageSent body=ConversationMessageCreate 409=CONVERSATION_NOT_WITH_PEOPLE,CONVERSATION_MOVED,MESSAGE_CANNOT_BE_SENT,MESSAGE_REFUSED_BY_CHANNEL,CONVERSATION_SEND_UNCONFIRMED sends
POST /conversations/{id}/return-to-ai conversations 200 ConversationReturned    body=ConversationReturnRequest 409=CONVERSATION_NOT_WITH_PEOPLE,CONVERSATION_MOVED,ORGANIZATION_NOT_ACTIVE
`;

const ROUTES: WaitingRoute[] = TABLE.trim()
  .split("\n")
  .map((line) => {
    const [method, path, module, status, component, ...more] = line.trim().split(/\s+/);
    const option = (name: string) => more.find((m) => m.startsWith(`${name}=`))?.split("=")[1];
    return {
      method: method as WaitingRoute["method"],
      path: `${ORG}${path!}`,
      module: module as Module,
      success: [status as "200" | "201", component!],
      body: option("body"),
      conflicts: option("409")?.split(",") ?? [],
      sends: more.includes("sends"),
    };
  });

const READS = ROUTES.filter((r) => r.method === "GET");
const WRITES = ROUTES.filter((r) => r.method === "POST");

/** The four routes from before the two areas: the approvals by execution. */
const OLDER: Array<[method: "GET" | "POST", path: string]> = [
  ["GET", `${ORG}/executions`],
  ["POST", `${ORG}/executions/{id}/approve`],
  ["POST", `${ORG}/executions/{id}/edit`],
  ["POST", `${ORG}/executions/{id}/reject`],
];

const label = (r: Pick<WaitingRoute, "method" | "path">) => `${r.method} ${r.path}`;

/** The text of one path item: from its line to the next path or top-level key. */
function pathBlock(path: string): string | null {
  const start = yamlLines.findIndex((line) => line === `  ${path}:`);
  if (start === -1) return null;
  let end = yamlLines.length;
  for (let i = start + 1; i < yamlLines.length; i++) {
    if (/^ {2}\/\S/.test(yamlLines[i]!) || /^\S/.test(yamlLines[i]!)) {
      end = i;
      break;
    }
  }
  return yamlLines.slice(start, end).join("\n");
}

/** The text of one operation of a path item, or null. */
function operationBlock(path: string, method: string): string | null {
  const block = pathBlock(path);
  if (block === null) return null;
  const lines = block.split("\n");
  const start = lines.findIndex((line) => line === `    ${method.toLowerCase()}:`);
  if (start === -1) return null;
  const end = lines.findIndex((line, i) => i > start && /^ {4}\S/.test(line));
  return lines.slice(start, end === -1 ? lines.length : end).join("\n");
}

/** The text of one answer of an operation, or null. */
function answerBlock(operation: string, status: string): string | null {
  const lines = operation.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`        "${status}":`));
  if (start === -1) return null;
  const end = lines.findIndex((line, i) => i > start && /^ {0,8}\S/.test(line));
  return lines.slice(start, end === -1 ? lines.length : end).join("\n");
}

/** The text of one component schema. */
function componentBlock(name: string): string {
  const start = yamlLines.findIndex((line) => line === `    ${name}:`);
  expect(start, name).toBeGreaterThan(-1);
  const end = yamlLines.findIndex((line, i) => i > start && /^ {0,4}\S/.test(line));
  return yamlLines.slice(start, end).join("\n");
}

/** The names of the properties a component declares at its first level. */
function propertiesOf(name: string): string[] {
  const lines = componentBlock(name).split("\n");
  const start = lines.findIndex((line) => line === "      properties:");
  expect(start, name).toBeGreaterThan(-1);
  const names: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^ {0,6}\S/.test(line)) break;
    const match = /^ {8}([a-z_]+):/.exec(line);
    if (match) names.push(match[1]!);
  }
  return names;
}

/** The names a component requires. */
function requiredOf(name: string): string[] {
  const block = componentBlock(name);
  const inline = /^ {6}required: \[([a-z_, ]+)\]$/m.exec(block);
  if (inline) return inline[1]!.split(", ");
  const lines = block.split("\n");
  const start = lines.findIndex((line) => line === "      required:");
  expect(start, name).toBeGreaterThan(-1);
  const names: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const match = /^ {8}- ([a-z_]+)$/.exec(line);
    if (!match) break;
    names.push(match[1]!);
  }
  return names;
}

/** A component's text without the lines of its descriptions, which are prose and not keys. */
function withoutDescriptions(block: string): string {
  const kept: string[] = [];
  let prose: number | null = null;
  for (const line of block.split("\n")) {
    const indent = line.length - line.trimStart().length;
    if (prose !== null) {
      if (line.trim() === "" || indent > prose) continue;
      prose = null;
    }
    if (/^\s*description: [|>]/.test(line)) prose = indent;
    else if (!/^\s*description:/.test(line)) kept.push(line);
  }
  return kept.join("\n");
}

/** Every key a component declares at any depth: its properties, and the ones of its examples. */
const everyPropertyOf = (name: string) =>
  [...withoutDescriptions(componentBlock(name)).matchAll(/^ {8,}([a-z_]+):/gm)].map((m) => m[1]!);

/** The text of a tag's own description. */
function tagBlock(name: string): string {
  const start = yamlLines.findIndex((line) => line === `  - name: ${name}`);
  expect(start, name).toBeGreaterThan(-1);
  const end = yamlLines.findIndex((line, i) => i > start && /^ {0,2}\S/.test(line));
  return yamlLines.slice(start, end).join("\n");
}

/** The names of the query parameters an operation declares. */
const queryOf = (operation: string) =>
  [...operation.matchAll(/^ {8}- name: ([a-z_]+)\n {10}in: query$/gm)].map((m) => m[1]!);

/** The error codes a text names: words in capitals joined by underscores. */
const codesIn = (block: string | null) => [
  ...new Set([...(block ?? "").matchAll(/\b[A-Z]+(?:_[A-Z]+)+\b/g)].map((m) => m[0])),
];

const text = (block: string | null) => (block ?? "").replace(/\s+/g, " ");
const operationOf = (r: Pick<WaitingRoute, "method" | "path">) =>
  operationBlock(r.path, r.method) ?? "";

/** Every format a route of the two areas answers or takes, and the ones they are made of. */
const AREA_COMPONENTS = yamlLines
  .slice(yamlLines.indexOf("  schemas:"), yamlLines.indexOf("  responses:"))
  .map((line) => /^ {4}((?:Approval|Conversation)[A-Za-z]*):$/.exec(line)?.[1])
  .filter((name): name is string => name !== undefined);

/** What a line of a list is made of, and the pages and the counts around it. */
const LIST_COMPONENTS = [
  "ApprovalSummary",
  "ApprovalPage",
  "ApprovalCounts",
  "ConversationSummary",
  "ConversationLastReply",
  "ConversationPage",
  "ConversationCounts",
  "ConversationCustomer",
];

/** What a write answers, and what those answers are made of. */
const WRITE_ANSWERS = [
  "ApprovalDecision",
  "ApprovalActionOutcome",
  "ApprovalRejection",
  "ConversationMessageSent",
  "ConversationMessageReceipt",
  "ConversationReturned",
];

const NEW_CODES = [
  "APPROVAL_NOT_WAITING",
  "APPROVAL_BEING_DECIDED",
  "APPROVAL_CONVERSATION_NOT_WITH_AI",
  "APPROVAL_CONVERSATION_MOVED",
  "APPROVAL_ACTION_FAILED",
  "MESSAGE_CANNOT_BE_SENT",
  "APPROVAL_SEND_UNCONFIRMED",
  "MESSAGE_REFUSED_BY_CHANNEL",
  "CONVERSATION_NOT_WITH_PEOPLE",
  "CONVERSATION_MOVED",
  "CONVERSATION_SEND_UNCONFIRMED",
  "EXECUTION_ANSWER_SENT",
];

describe("openapi contract — approvals and the conversations that wait for a person", () => {
  it("has the twelve routes of the two areas, and is contract 1.35.0", () => {
    expect(ROUTES).toHaveLength(12);
    expect(new Set(ROUTES.map(label)).size).toBe(12);
    expect(yaml).toMatch(/^info:\n {2}title: bevox-backend\n {2}version: 1\.35\.0$/m);
  });

  it("declares every route with its method", () => {
    expect(ROUTES.filter((r) => operationBlock(r.path, r.method) === null).map(label)).toEqual([]);
  });

  it("declares nothing under the two paths that is not in the list", () => {
    const known = new Set(ROUTES.map(label));
    const areaPath =
      /^ {2}(\/api\/v1\/organizations\/\{organization_id\}\/(approvals|conversations)(\/\S*)?):$/;
    const declared: string[] = [];
    yamlLines.forEach((line, index) => {
      const path = areaPath.exec(line)?.[1];
      if (path === undefined) return;
      for (let i = index + 1; i < yamlLines.length && !/^ {0,2}\S/.test(yamlLines[i]!); i++) {
        const method = /^ {4}(get|post|patch|put|delete):$/.exec(yamlLines[i]!)?.[1];
        if (method) declared.push(`${method.toUpperCase()} ${path}`);
      }
    });
    expect(declared.length).toBe(ROUTES.length);
    expect(declared.filter((route) => !known.has(route))).toEqual([]);
    // The staff has no route of either area: its panel is not changed by them.
    expect(yaml).not.toMatch(
      /^ {2}\/api\/v1\/staff\/organizations\/\S+\/(approvals|conversations)/m,
    );
  });

  it("answers every route with its component, only its success status, and its refusals", () => {
    for (const r of ROUTES) {
      const operation = operationOf(r);
      const [status, component] = r.success;
      expect(answerBlock(operation, status), label(r)).toContain(
        `$ref: "#/components/schemas/${component}"`,
      );
      for (const other of ["200", "201", "202", "204"].filter((s) => s !== status)) {
        expect(answerBlock(operation, other), `${label(r)} ${other}`).toBeNull();
      }
      for (const refusal of ["400", "401", "403", "404", "429"]) {
        expect(answerBlock(operation, refusal), `${label(r)} ${refusal}`).not.toBeNull();
      }
      expect(answerBlock(operation, "400"), label(r)).toContain("`INVALID_INPUT`");
      expect(answerBlock(operation, "404"), label(r)).toContain("(`NOT_FOUND`)");
    }
  });

  it("names every conflict by its code, and no other code", () => {
    for (const r of ROUTES) {
      const conflict = answerBlock(operationOf(r), "409");
      expect(conflict !== null, label(r)).toBe(r.conflicts.length > 0);
      expect(codesIn(conflict).sort(), label(r)).toEqual([...r.conflicts].sort());
      // Every conflict of a route is also said in its description, or in its tag.
      const said = `${operationOf(r)}\n${tagBlock(r.module)}`;
      for (const code of r.conflicts) expect(said, `${label(r)} ${code}`).toContain(code);
    }
    // A read refuses nothing by state.
    for (const r of READS) expect(r.conflicts, label(r)).toEqual([]);
  });

  it("answers 502 where a message is sent, and nowhere else", () => {
    for (const r of ROUTES) {
      const gateway = answerBlock(operationOf(r), "502");
      expect(gateway !== null, label(r)).toBe(r.sends);
      if (r.sends) {
        expect(gateway, label(r)).toContain("UPSTREAM_UNAVAILABLE");
        expect(text(gateway), label(r)).toContain("No message is recorded as sent");
        expect(text(gateway), label(r)).toContain("the same request may be sent again");
      }
    }
    expect(ROUTES.filter((r) => r.sends).map(label)).toEqual([
      `POST ${ORG}/approvals/{id}/approve`,
      `POST ${ORG}/approvals/{id}/edit`,
      `POST ${ORG}/conversations/{id}/messages`,
    ]);
  });

  it("takes a body on every write, a closed component of its area, and none on a read", () => {
    for (const r of WRITES) {
      const operation = operationOf(r);
      expect(r.body, label(r)).toBeDefined();
      expect(operation, label(r)).toContain("requestBody:\n        required: true");
      expect(operation.slice(operation.indexOf("requestBody:")), label(r)).toContain(
        `$ref: "#/components/schemas/${r.body!}"`,
      );
    }
    for (const r of READS) {
      expect(r.body, label(r)).toBeUndefined();
      expect(operationOf(r), label(r)).not.toMatch(/^ {6}requestBody:/m);
    }
  });

  it("answers no free object on any route of the two areas", () => {
    for (const r of ROUTES) {
      expect(operationOf(r), label(r)).not.toContain("additionalProperties: true");
      expect(operationOf(r), label(r)).not.toContain("GenericResource");
      expect(operationOf(r), label(r)).not.toContain("ResourceList");
    }
  });

  it("declares the formats of the two areas as closed components", () => {
    expect(AREA_COMPONENTS.length).toBe(33);
    for (const name of AREA_COMPONENTS) {
      expect(componentBlock(name), name).toMatch(/^ {6}additionalProperties: false$/m);
      expect(componentBlock(name), name).not.toContain("additionalProperties: true");
    }
  });

  // ----- Who may call -----

  it("asks the role operator and the route's module, in the description and in the 403", () => {
    for (const r of ROUTES) {
      const operation = text(operationOf(r));
      const forbidden = text(answerBlock(operationOf(r), "403"));
      expect(operation, label(r)).toContain("organization role `operator` or above");
      expect(operation, label(r)).toContain(
        `each only with the \`${r.module}\` module in its effective access`,
      );
      expect(forbidden, label(r)).toContain("below `operator` (`details.required_role`)");
      expect(forbidden, label(r)).toContain(`the \`${r.module}\` module (\`details.module\`)`);
      expect(forbidden, label(r)).toContain("`ORGANIZATION_DISABLED`");
    }
  });

  it("is never open to the role professional_viewer, nor to a partner key", () => {
    for (const r of ROUTES) {
      const operation = text(operationOf(r));
      const forbidden = text(answerBlock(operationOf(r), "403"));
      expect(operation, label(r)).toContain(
        "A member with the role `professional_viewer` reaches no route of this module",
      );
      expect(operation, label(r)).toContain("A partner key opens none of them either");
      expect(operation, label(r)).toContain(
        "403 `FORBIDDEN` with `details.reason` `person_required` before anything is read",
      );
      expect(forbidden, label(r)).toContain("a partner key (`details.reason` `person_required`)");
      // No route says that the key reaches it, as the routes of the other areas do.
      expect(operation, label(r)).not.toContain("which reaches every route of the module");
    }
    for (const module of ["approvals", "conversations"] as const) {
      const tag = text(tagBlock(module));
      expect(tag, module).toContain("`professional_viewer` reaches none of them");
      expect(tag, module).toContain("`details.reason` `person_required`");
    }
  });

  it("lists the login, the embed access token and the key it refuses; never the staff token", () => {
    for (const r of ROUTES) {
      const operation = operationOf(r);
      for (const scheme of ["clerkBearer", "embedAccess", "partnerKey"]) {
        expect(operation, `${label(r)} ${scheme}`).toContain(`- ${scheme}: []`);
      }
      expect(operation, label(r)).not.toContain("- staffBearer: []");
      expect(operation, label(r)).not.toContain("- executionToken: []");
    }
  });

  it("an id of another organization answers as one that does not exist", () => {
    for (const r of ROUTES.filter((route) => route.path.includes("{id}"))) {
      expect(text(answerBlock(operationOf(r), "404")), label(r)).toMatch(
        /The (answer|conversation) is another organization's or does not exist, with no difference between the two/,
      );
    }
  });

  it("asks Idempotency-Key of every write, and of no read", () => {
    for (const r of ROUTES) {
      const has = operationOf(r).includes('$ref: "#/components/parameters/IdempotencyKey"');
      expect(has, label(r)).toBe(r.method === "POST");
    }
    expect(WRITES).toHaveLength(5);
  });

  // ----- What the person saw -----

  it("every write says which last message the person saw", () => {
    for (const r of WRITES) {
      expect(requiredOf(r.body!), r.body).toContain("last_seen_message_id");
      expect(componentBlock(r.body!), r.body).toMatch(
        /^ {8}last_seen_message_id:\n {10}type: string\n {10}format: uuid$/m,
      );
      // An id that is no message of the conversation is a bad request, not a pass.
      expect(text(answerBlock(operationOf(r), "400")), label(r)).toContain(
        "a `last_seen_message_id` that is no message of",
      );
      // And a newer message refuses the write.
      const moved = r.module === "approvals" ? "APPROVAL_CONVERSATION_MOVED" : "CONVERSATION_MOVED";
      expect(r.conflicts, label(r)).toContain(moved);
      expect(text(answerBlock(operationOf(r), "409")), label(r)).toContain(
        "`details.newer_messages`",
      );
    }
    expect(text(tagBlock("approvals"))).toContain("Every decision carries `last_seen_message_id`");
    expect(text(tagBlock("conversations"))).toContain("Every write carries `last_seen_message_id`");
  });

  it("a person's message carries an id of its own, so that a retry is not delivered twice", () => {
    expect(requiredOf("ConversationMessageCreate")).toEqual([
      "text",
      "client_message_id",
      "last_seen_message_id",
    ]);
    expect(componentBlock("ConversationMessageCreate")).toMatch(
      /^ {8}client_message_id:\n {10}type: string\n {10}format: uuid$/m,
    );
    const send = text(operationOf({ method: "POST", path: `${ORG}/conversations/{id}/messages` }));
    expect(send).toContain("so that it is not delivered twice");
    expect(send).toContain("with the same `client_message_id`");
  });

  it("a text a person sends has from 1 to 4096 characters", () => {
    for (const name of ["ApprovalEditRequest", "ConversationMessageCreate"]) {
      expect(componentBlock(name), name).toMatch(
        /^ {8}text:\n {10}type: string\n {10}minLength: 1\n {10}maxLength: 4096$/m,
      );
    }
    expect(componentBlock("ApprovalRejectRequest")).toMatch(
      /^ {8}reason_text:\n {10}type: string\n {10}minLength: 1\n {10}maxLength: 500$/m,
    );
  });

  // ----- Personal data -----

  it("a line of the queue has no text and no whole phone", () => {
    expect(propertiesOf("ApprovalSummary")).toEqual([
      "id",
      "kind",
      "customer",
      "conversation_id",
      "waiting_since",
      "expires_at",
      "expires_day",
      "expires_time",
      "reply_until",
      "reply_until_day",
      "reply_until_time",
      "customer_wrote_after",
      "send_unconfirmed",
    ]);
    expect(propertiesOf("ApprovalPage")).toEqual([
      "data",
      "pagination",
      "now",
      "today",
      "timezone",
    ]);
    expect(componentBlock("ApprovalPage")).toContain(
      '$ref: "#/components/schemas/ApprovalSummary"',
    );
    expect(propertiesOf("ApprovalCounts")).toEqual([
      "waiting",
      "oldest_waiting_since",
      "conversations_waiting_person",
      "conversations_needs_reply",
      "now",
      "today",
      "timezone",
    ]);
  });

  it("a line of the conversations has no text and no whole phone", () => {
    expect(propertiesOf("ConversationSummary")).toEqual([
      "id",
      "customer",
      "why",
      "needs_reply",
      "waiting_since",
      "reply_until",
      "reply_until_day",
      "reply_until_time",
      "last_reply",
      "send_unconfirmed",
    ]);
    expect(propertiesOf("ConversationLastReply")).toEqual(["person_name", "at", "day", "time"]);
    expect(propertiesOf("ConversationPage")).toEqual([
      "data",
      "pagination",
      "now",
      "today",
      "timezone",
    ]);
    expect(componentBlock("ConversationPage")).toContain(
      '$ref: "#/components/schemas/ConversationSummary"',
    );
    expect(propertiesOf("ConversationCounts")).toEqual([
      "waiting_person",
      "needs_reply",
      "now",
      "today",
      "timezone",
    ]);
    // Why a conversation waits is a fixed word, never the AI's own reason.
    expect(componentBlock("ConversationSummary")).toContain(
      "enum: [asked_person, ai_could_not_answer, send_failed, send_unconfirmed, sensitive_topic, business_suspended, team_took]",
    );
  });

  it("the customer of a line is a name and the end of the phone", () => {
    expect(propertiesOf("ConversationCustomer")).toEqual(["id", "name", "phone_tail"]);
    expect(componentBlock("ConversationCustomer")).toContain("pattern: '^\\d{4}$'");
    for (const name of [
      "ApprovalSummary",
      "ApprovalDetail",
      "ConversationSummary",
      "ConversationDetail",
    ]) {
      expect(componentBlock(name), name).toMatch(
        /^ {8}customer:\n {10}\$ref: "#\/components\/schemas\/ConversationCustomer"$/m,
      );
    }
  });

  it("nothing a list is made of names a text, a message, a phone or a free reason", () => {
    for (const name of LIST_COMPONENTS) {
      expect(
        everyPropertyOf(name).filter((p) =>
          /^(text|messages?|phone|\w*email|notes\w*|reason\w*|actions?|events?)$/.test(p),
        ),
        name,
      ).toEqual([]);
    }
    // And the lists take a page, never a term to search by.
    for (const path of [`${ORG}/approvals`, `${ORG}/conversations/waiting`]) {
      expect(queryOf(operationOf({ method: "GET", path })), path).toEqual(["page", "per_page"]);
      expect(text(operationOf({ method: "GET", path })), path).toContain(
        "It takes no search term and no filter",
      );
    }
  });

  it("no route of the two areas takes a name, a phone or a text in its address", () => {
    const allowed = new Set(["page", "per_page", "before", "limit"]);
    for (const r of ROUTES) {
      expect(
        queryOf(operationOf(r)).filter((name) => !allowed.has(name)),
        label(r),
      ).toEqual([]);
      expect(r.path.match(/\{[a-z_]+\}/g) ?? [], label(r)).toEqual(
        r.path.includes("{id}") ? ["{organization_id}", "{id}"] : ["{organization_id}"],
      );
    }
  });

  it("no format of the two areas carries a whole phone, an e-mail or the team's notes", () => {
    for (const name of AREA_COMPONENTS) {
      expect(
        everyPropertyOf(name).filter((p) => /phone|email|notes/.test(p) && p !== "phone_tail"),
        name,
      ).toEqual([]);
    }
  });

  it("no format of the two areas carries what the AI proposed as the AI wrote it", () => {
    for (const name of AREA_COMPONENTS) {
      expect(
        everyPropertyOf(name).filter((p) =>
          /^(proposals?|params|result_payload|payload|response_text|idempotency_key|suggestion_type|sender\w*|customer_name|customer_phone|calendar_id|member_id)$/.test(
            p,
          ),
        ),
        name,
      ).toEqual([]);
    }
    // An action is answered in words: what, which service, who, which day and hour.
    expect(propertiesOf("ApprovalAction")).toEqual([
      "type",
      "service",
      "professional",
      "date",
      "start_time",
      "appointment",
      "runnable",
      "problem",
      "outcome",
      "appointment_id",
    ]);
    expect(componentBlock("ApprovalAction")).toContain("enum: [book, move, cancel, waitlist]");
    expect(componentBlock("ApprovalAction")).toContain(
      '$ref: "#/components/schemas/AgendaService"',
    );
    expect(componentBlock("ApprovalAction")).toContain(
      '$ref: "#/components/schemas/AgendaProfessional"',
    );
    expect(text(tagBlock("approvals"))).toContain(
      "No answer of these routes carries what the AI proposed as the AI wrote it",
    );
  });

  it("the text is only in the read of one answer, of one conversation, and in what a person sends", () => {
    const withText = AREA_COMPONENTS.filter((name) => propertiesOf(name).includes("text"));
    expect(withText.sort()).toEqual([
      "ApprovalDetail",
      "ApprovalEditRequest",
      "ConversationMessage",
      "ConversationMessageCreate",
      "ConversationMessageInDoubt",
    ]);
    // A message is in the two reads of a conversation and beside one answer, nowhere else.
    const withMessages = AREA_COMPONENTS.filter((name) =>
      componentBlock(name).includes('$ref: "#/components/schemas/ConversationMessage"'),
    );
    expect(withMessages.sort()).toEqual([
      "ApprovalConversation",
      "ConversationDetail",
      "ConversationMessagePage",
    ]);
  });

  it("the answer of a write carries no text, no name and no clock", () => {
    for (const name of WRITE_ANSWERS) {
      expect(
        everyPropertyOf(name).filter((p) =>
          /^(text|\w*name|reason\w*|now|today|timezone|messages|customer)$/.test(p),
        ),
        name,
      ).toEqual([]);
    }
    for (const r of WRITES) expect(WRITE_ANSWERS, label(r)).toContain(r.success[1]);
    expect(propertiesOf("ConversationMessageSent")).toEqual(["message", "owner"]);
    expect(propertiesOf("ConversationMessageReceipt")).toEqual(["id", "at", "day", "time"]);
    for (const module of ["approvals", "conversations"] as const) {
      expect(text(tagBlock(module)), module).toMatch(
        /The answer of a (decision|write) carries no text/,
      );
    }
  });

  it("an audit event, an error and an address hold ids and codes only", () => {
    for (const module of ["approvals", "conversations"] as const) {
      expect(text(tagBlock(module)), module).toMatch(
        /Addresses, errors \(`details`\), live events and audit events .*hold ids and codes only/,
      );
    }
    const edit = text(operationOf({ method: "POST", path: `${ORG}/approvals/{id}/edit` }));
    expect(edit).toContain("says that the text was edited and never the text");
    const send = text(operationOf({ method: "POST", path: `${ORG}/conversations/{id}/messages` }));
    expect(send).toContain("with its author's membership");
    expect(send).toContain("never the text");
    expect(text(componentBlock("ApprovalRejectRequest"))).toContain("answered by no route");
  });

  // ----- The clock -----

  it("every read answers the server's clock and the business's today and time zone", () => {
    for (const r of READS) {
      expect(propertiesOf(r.success[1]), r.success[1]).toEqual(
        expect.arrayContaining(["now", "today", "timezone"]),
      );
      expect(requiredOf(r.success[1]), r.success[1]).toEqual(
        expect.arrayContaining(["now", "today", "timezone"]),
      );
      expect(text(componentBlock(r.success[1])), r.success[1]).toContain(
        "Today's date in the business's time zone.",
      );
    }
    // An instant a screen shows as a time of day comes with its day and its time.
    for (const [name, fields] of [
      ["ApprovalSummary", ["expires", "reply_until"]],
      ["ApprovalDetail", ["expires", "reply_until", "decided"]],
      ["ApprovalDecision", ["decided"]],
      ["ConversationSummary", ["reply_until"]],
      ["ConversationDetail", ["reply_until"]],
    ] as const) {
      for (const field of fields) {
        expect(propertiesOf(name), `${name} ${field}`).toEqual(
          expect.arrayContaining([`${field}_day`, `${field}_time`]),
        );
      }
    }
    for (const name of ["ConversationMessage", "ConversationEvent", "ConversationLastReply"]) {
      expect(propertiesOf(name), name).toEqual(expect.arrayContaining(["at", "day", "time"]));
    }
  });

  // ----- The states a screen tells apart -----

  it("names the states of an answer, its kinds and what the caller may do", () => {
    const detail = componentBlock("ApprovalDetail");
    expect(detail).toContain("enum: [waiting, sent, rejected, expired, not_delivered, cancelled]");
    expect(detail).toContain("enum: [reply, agenda, money]");
    expect(detail).toContain("enum: [whatsapp, instagram, null]");
    expect(propertiesOf("ApprovalDetail")).toEqual(
      expect.arrayContaining([
        ...propertiesOf("ApprovalSummary"),
        "state",
        "channel",
        "text",
        "actions",
        "decided_at",
        "decided_by_me",
        "conversation",
        "can",
      ]),
    );
    expect(propertiesOf("ApprovalConversation")).toEqual([
      "id",
      "owner",
      "messages",
      "has_more",
      "prepared_through_message_id",
    ]);
    expect(propertiesOf("ApprovalCan")).toEqual([
      "approve",
      "edit",
      "run_actions",
      "reject",
      "take",
    ]);
    expect(propertiesOf("ApprovalPermission")).toEqual(["allowed", "because"]);
    // Every reason a message cannot go is also a reason a button is off.
    const because = componentBlock("ApprovalPermission");
    for (const reason of [
      "not_waiting",
      "conversation_with_people",
      "window_closed",
      "no_recipient",
      "channel_not_connected",
      "empty_text",
      "needs_admin",
      "action_not_runnable",
      "module_missing",
      "being_sent",
    ]) {
      expect(because, reason).toMatch(new RegExp(`^ {12}- ${reason}$`, "m"));
    }
    expect(componentBlock("ApprovalDecision")).toContain("enum: [sent, not_delivered]");
    expect(componentBlock("ApprovalRejection")).toContain(
      "enum: [new_answer_coming, none, with_me]",
    );
  });

  it("an answer past its expiry is expired in every answer, whatever the sweep", () => {
    expect(text(tagBlock("approvals"))).toContain(
      "From that instant on it is `expired` in every answer of these routes and refused by every decision",
    );
    expect(text(operationOf({ method: "GET", path: `${ORG}/approvals` }))).toContain(
      "neither is one past its `expires_at`",
    );
  });

  it("names the reasons of a rejection, and what a rejection may ask next", () => {
    const body = componentBlock("ApprovalRejectRequest");
    for (const reason of [
      "wrong_information",
      "wrong_tone",
      "missing_context",
      "customer_wrote_again",
      "window_closed",
      "conversation_with_people",
      "answer_myself",
      "other",
    ]) {
      expect(body, reason).toMatch(new RegExp(`^ {12}- ${reason}$`, "m"));
    }
    expect(body).toContain("enum: [take]");
    expect(requiredOf("ApprovalRejectRequest")).toEqual(["last_seen_message_id", "reason_code"]);
    const reject = operationOf({ method: "POST", path: `${ORG}/approvals/{id}/reject` });
    expect(text(answerBlock(reject, "403"))).toContain(
      "does not have the `conversations` module (`details.module`)",
    );
    // Sending without booking is asked in the body, by the two routes that send.
    for (const name of ["ApprovalApproveRequest", "ApprovalEditRequest"]) {
      expect(componentBlock(name), name).toContain("enum: [run, skip]");
    }
  });

  it("an answer of money asks an admin", () => {
    for (const verb of ["approve", "edit"]) {
      const operation = operationOf({ method: "POST", path: `${ORG}/approvals/{id}/${verb}` });
      expect(text(operation), verb).toContain(
        "An answer of kind `money` asks the organization role `admin`",
      );
      expect(text(answerBlock(operation, "403")), verb).toContain(
        "of kind `money` and the caller's role is below `admin` (`details.required_role`)",
      );
    }
  });

  it("names who has a conversation, what happened to it and what the caller may do", () => {
    const detail = componentBlock("ConversationDetail");
    expect(detail).toContain("enum: [ai, queue, person]");
    expect(propertiesOf("ConversationDetail")).toEqual([
      "id",
      "customer",
      "channel",
      "owner",
      "with",
      "reply_until",
      "reply_until_day",
      "reply_until_time",
      "messages",
      "has_more",
      "send_unconfirmed",
      "unconfirmed_messages",
      "events",
      "pending_approval_id",
      "can",
      "now",
      "today",
      "timezone",
    ]);
    expect(propertiesOf("ConversationCan")).toEqual(["reply", "return_to_ai"]);
    expect(componentBlock("ConversationPermission")).toContain(
      "enum: [with_ai, window_closed, no_recipient, channel_not_connected, organization_not_active, null]",
    );
    expect(componentBlock("ConversationEvent")).toContain(
      "enum: [handed_to_team, taken_by_person, returned_to_ai]",
    );
    expect(propertiesOf("ConversationEvent")).toEqual(["kind", "why", "at", "day", "time"]);
    const message = componentBlock("ConversationMessage");
    expect(message).toContain("enum: [customer, ai, person]");
    expect(message).toContain("enum: [image, audio, document, video, sticker, null]");
    expect(propertiesOf("ConversationMessage")).toEqual([
      "id",
      "from",
      "person_name",
      "by_me",
      "text",
      "media",
      "at",
      "day",
      "time",
    ]);
    expect(propertiesOf("ConversationMessagePage")).toEqual(
      expect.arrayContaining(["messages", "has_more", "events"]),
    );
  });

  it("says, of every refusal, what a screen may do next", () => {
    const approvals = text(tagBlock("approvals"));
    for (const code of [
      "APPROVAL_BEING_DECIDED",
      "APPROVAL_NOT_WAITING",
      "APPROVAL_CONVERSATION_NOT_WITH_AI",
      "APPROVAL_CONVERSATION_MOVED",
      "MESSAGE_CANNOT_BE_SENT",
      "APPROVAL_SEND_UNCONFIRMED",
      "APPROVAL_ACTION_FAILED",
      "UPSTREAM_UNAVAILABLE",
    ]) {
      expect(approvals, code).toMatch(new RegExp(`\`${code}\`[^-]*?Next: `));
    }
    for (const reason of [
      "window_closed",
      "no_recipient",
      "channel_not_connected",
      "empty_text",
      "slot_taken",
      "not_possible",
    ]) {
      expect(approvals, reason).toContain(`\`${reason}\``);
    }
    const conversations = text(tagBlock("conversations"));
    for (const code of [
      "CONVERSATION_NOT_WITH_PEOPLE",
      "CONVERSATION_MOVED",
      "MESSAGE_CANNOT_BE_SENT",
      "MESSAGE_REFUSED_BY_CHANNEL",
      "UPSTREAM_UNAVAILABLE",
      "ORGANIZATION_NOT_ACTIVE",
    ]) {
      expect(conversations, code).toMatch(new RegExp(`\`${code}\`[^-]*?Next: `));
    }
  });

  it("says what a refusal carries beside its code, as the server answers it", () => {
    const approvals = text(tagBlock("approvals"));
    // Until when a sending may still be running, and whether the message may have left.
    expect(approvals).toMatch(/`APPROVAL_BEING_DECIDED`[^-]*`details\.retry_after_seconds`/);
    expect(approvals).toMatch(/`UPSTREAM_UNAVAILABLE`[^-]*`details\.send_unconfirmed`/);
    // An action by its word, never by the name a model gave a tool; and what was made before it.
    expect(approvals).toMatch(/`APPROVAL_ACTION_FAILED`[^-]*`details\.partial`/);
    for (const word of ["book", "move", "cancel", "waitlist", "charge", "refund", "unknown"]) {
      expect(approvals, word).toContain(`\`${word}\``);
    }
    for (const path of [`${ORG}/approvals/{id}`, `${ORG}/executions/{id}`]) {
      for (const verb of ["approve", "edit"]) {
        const operation = operationBlock(`${path}/${verb}`, "POST") ?? "";
        const name = `${path} ${verb}`;
        // The sendings one process holds at once are limited.
        expect(operation, name).toContain(
          '"429": { $ref: "#/components/responses/TooManySendings" }',
        );
        expect(text(answerBlock(operation, "502")), name).toContain("`details.send_unconfirmed`");
      }
    }
    const limited = text(yaml.slice(yaml.indexOf("    TooManySendings:"))).slice(0, 600);
    expect(limited).toContain("`RATE_LIMITED`");
    expect(limited).toContain("`approval_sends`");
    expect(limited).toContain("Retry-After:");
  });

  it("says that the message of an answer may have left without anybody knowing", () => {
    expect(componentBlock("ApprovalDetail")).toMatch(
      /^ {8}send_unconfirmed:\n {10}type: boolean$/m,
    );
    // Of one answer, of its line in the queue, of a decision and of a conversation: a yes or a no.
    for (const name of [
      "ApprovalDetail",
      "ApprovalSummary",
      "ApprovalDecision",
      "ConversationSummary",
      "ConversationDetail",
    ]) {
      expect(componentBlock(name), name).toMatch(/^ {8}send_unconfirmed:\n {10}type: boolean$/m);
      expect(requiredOf(name), name).toContain("send_unconfirmed");
    }
    // An answer that was not delivered no longer promises that the customer has nothing.
    for (const name of ["ApprovalDetail", "ApprovalDecision"]) {
      expect(text(componentBlock(name)), name).not.toContain("the customer received nothing and");
    }
  });

  it("a message in doubt has a name, says whose it is, since when and until when it may be on its way", () => {
    expect(propertiesOf("ConversationMessageInDoubt")).toEqual([
      "id",
      "from",
      "text",
      "by_me",
      "person_name",
      "at",
      "day",
      "time",
      "running_until",
    ]);
    expect(requiredOf("ConversationMessageInDoubt")).toEqual(
      propertiesOf("ConversationMessageInDoubt"),
    );
    expect(text(componentBlock("ConversationMessageInDoubt"))).toContain("is kept nowhere");
    // The name is what a write says the person was told of; it may be left out.
    expect(propertiesOf("ConversationMessageCreate")).toContain("unconfirmed_seen");
    expect(requiredOf("ConversationMessageCreate")).not.toContain("unconfirmed_seen");
    // Of one conversation only: a line of the list has the boolean and nothing else of it.
    expect(propertiesOf("ConversationSummary")).not.toContain("unconfirmed_messages");
  });

  it("a sending over one nobody confirmed says that the person was told, or is refused", () => {
    for (const name of ["ApprovalApproveRequest", "ApprovalEditRequest"]) {
      expect(componentBlock(name), name).toMatch(
        /^ {8}send_unconfirmed_seen:\n {10}type: boolean$/m,
      );
      // It may be left out: only an answer with such a try asks for it.
      expect(requiredOf(name), name).not.toContain("send_unconfirmed_seen");
      expect(propertiesOf(name), name).toContain("send_unconfirmed_id");
      expect(requiredOf(name), name).not.toContain("send_unconfirmed_id");
    }
    for (const field of ["send_unconfirmed_id", "unconfirmed_text"]) {
      expect(requiredOf("ApprovalDetail")).toContain(field);
      expect(propertiesOf("ApprovalSummary")).not.toContain(field);
    }
    expect(propertiesOf("ApprovalRejectRequest")).not.toContain("send_unconfirmed_seen");
    // The older routes cannot say it, and say that they are refused.
    for (const verb of ["approve", "edit"]) {
      const older = operationBlock(`${ORG}/executions/{id}/${verb}`, "POST") ?? "";
      expect(text(answerBlock(older, "409")), verb).toContain("APPROVAL_SEND_UNCONFIRMED");
      expect(text(older), verb).toContain("cannot say that the person was told");
    }
  });

  it("says that a rejection may take the conversation, and what it asks for that", () => {
    const reject = operationOf({ method: "POST", path: `${ORG}/approvals/{id}/reject` });
    expect(text(reject)).toContain("put in the caller's name instead");
    expect(text(reject)).toContain("asks the `conversations` module");
    expect(reject).not.toMatch(/^ {8}"501":/m);
    expect(componentBlock("ApprovalPermission")).not.toContain("not_built");
  });

  it("lists the error codes of the two areas", () => {
    const error = componentBlock("Error");
    for (const code of NEW_CODES) {
      expect(error, code).toMatch(new RegExp(`^ {16}- ${code}$`, "m"));
    }
    // Every code a route of the two areas names is a new one or one the server already has.
    const known = new Set([...NEW_CODES, "ORGANIZATION_NOT_ACTIVE"]);
    for (const r of ROUTES) {
      expect(
        r.conflicts.filter((code) => !known.has(code)),
        label(r),
      ).toEqual([]);
    }
  });

  it("names the two modules where an access names its modules", () => {
    for (const name of ["TeamAdjustments", "TeamProfileModule"]) {
      const enums = componentBlock(name).match(/enum: \[diagnostic, [a-z, ]+\]/g) ?? [];
      expect(enums.length, name).toBeGreaterThan(0);
      for (const line of enums) {
        expect(line, name).toBe(
          "enum: [diagnostic, faq, team, services, professionals, customers, agenda, autonomy, approvals, conversations]",
        );
      }
    }
  });

  // ----- The older routes -----

  it("keeps the four older approval routes, for a login only, with their bodies and answers", () => {
    for (const [method, path] of OLDER) {
      const operation = operationBlock(path, method) ?? "";
      const name = `${method} ${path}`;
      expect(operation, name).toContain("- clerkBearer: []");
      for (const scheme of ["embedAccess", "partnerKey", "staffBearer"]) {
        expect(operation, `${name} ${scheme}`).not.toContain(`- ${scheme}: []`);
      }
      expect(text(operation), name).toContain("Kept for callers from before 1.34.0");
    }
    expect(componentBlock("ExecutionEditBody")).toContain("required: [response_text]");
    expect(componentBlock("ExecutionRejectBody")).toContain("required: [rejection_reason_code]");
    expect(componentBlock("ExecutionApprovalResult")).toContain("enum: [done, error]");
    expect(componentBlock("ExecutionRejectionResult")).toContain("enum: [rejected]");
    expect(propertiesOf("PendingExecution")).toContain("result_payload");
  });

  it("the older decisions name their refusals, and are never refused for a message not seen", () => {
    const sending = [
      "APPROVAL_BEING_DECIDED",
      "APPROVAL_NOT_WAITING",
      "APPROVAL_CONVERSATION_NOT_WITH_AI",
      "MESSAGE_CANNOT_BE_SENT",
      "APPROVAL_SEND_UNCONFIRMED",
      "APPROVAL_ACTION_FAILED",
    ];
    for (const verb of ["approve", "edit"]) {
      const operation = operationBlock(`${ORG}/executions/{id}/${verb}`, "POST") ?? "";
      expect(codesIn(answerBlock(operation, "409")).sort(), verb).toEqual([...sending].sort());
      expect(answerBlock(operation, "502"), verb).toContain("UPSTREAM_UNAVAILABLE");
      expect(text(operation), verb).toContain("it carries no `last_seen_message_id`");
    }
    const reject = operationBlock(`${ORG}/executions/{id}/reject`, "POST") ?? "";
    expect(codesIn(answerBlock(reject, "409")).sort()).toEqual([
      "APPROVAL_BEING_DECIDED",
      "APPROVAL_NOT_WAITING",
    ]);
    expect(answerBlock(reject, "502")).toBeNull();
    expect(text(tagBlock("approvals"))).toContain(
      "are never refused with `APPROVAL_CONVERSATION_MOVED`",
    );
  });

  it("keeps src/types/api.ts generated from the contract of the two areas", () => {
    const types = readFileSync(resolve(root, "src/types/api.ts"), "utf8");
    for (const r of ROUTES) expect(types, r.path).toContain(`"${r.path}"`);
    for (const name of AREA_COMPONENTS)
      expect(types, name).toMatch(new RegExp(`^ {8}${name}: \\S`, "m"));
  });
});

// ----- Compile time: `pnpm typecheck` fails when a format gains what it must not carry. -----

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;
type Api = components["schemas"];
type Json<T> = T extends { content: { "application/json": infer B } } ? B : never;
/** Whether a format has none of the keys. */
type Without<T, K extends string> = Extract<keyof T, K> extends never ? true : false;

type QueueAnswer = Json<
  paths["/api/v1/organizations/{organization_id}/approvals"]["get"]["responses"]["200"]
>;
type QueueQuery = NonNullable<
  paths["/api/v1/organizations/{organization_id}/approvals"]["get"]["parameters"]["query"]
>;
type ApproveAnswer = Json<
  paths["/api/v1/organizations/{organization_id}/approvals/{id}/approve"]["post"]["responses"]["200"]
>;
type EditAnswer = Json<
  paths["/api/v1/organizations/{organization_id}/approvals/{id}/edit"]["post"]["responses"]["200"]
>;
type WaitingAnswer = Json<
  paths["/api/v1/organizations/{organization_id}/conversations/waiting"]["get"]["responses"]["200"]
>;
type WaitingQuery = NonNullable<
  paths["/api/v1/organizations/{organization_id}/conversations/waiting"]["get"]["parameters"]["query"]
>;
type SendAnswer = Json<
  paths["/api/v1/organizations/{organization_id}/conversations/{id}/messages"]["post"]["responses"]["201"]
>;
type OlderQuery = NonNullable<
  paths["/api/v1/organizations/{organization_id}/conversations/{id}/messages"]["get"]["parameters"]["query"]
>;

export type ApprovalsContractAssertions = [
  // A line of a list: a name and the end of a phone, never a text.
  Expect<Equal<keyof Api["ConversationCustomer"], "id" | "name" | "phone_tail">>,
  Expect<Equal<Api["ConversationCustomer"]["phone_tail"], string | null>>,
  Expect<Equal<QueueAnswer["data"][number], Api["ApprovalSummary"]>>,
  Expect<Equal<WaitingAnswer["data"][number], Api["ConversationSummary"]>>,
  Expect<Equal<Api["ApprovalSummary"]["customer"], Api["ConversationCustomer"]>>,
  Expect<Equal<Api["ConversationSummary"]["customer"], Api["ConversationCustomer"]>>,
  Expect<Without<Api["ApprovalSummary"], "text" | "messages" | "actions" | "conversation">>,
  Expect<Without<Api["ConversationSummary"], "text" | "messages" | "events">>,
  Expect<Equal<keyof Api["ConversationLastReply"], "person_name" | "at" | "day" | "time">>,
  Expect<Equal<keyof QueueQuery, "page" | "per_page">>,
  Expect<Equal<keyof WaitingQuery, "page" | "per_page">>,
  Expect<Equal<keyof OlderQuery, "before" | "limit">>,
  // The answer of a write: no text, no name, no clock.
  Expect<Equal<ApproveAnswer, Api["ApprovalDecision"]>>,
  Expect<Equal<EditAnswer, ApproveAnswer>>,
  Expect<Without<Api["ApprovalDecision"], "text" | "customer" | "now" | "today" | "timezone">>,
  Expect<Without<Api["ApprovalRejection"], "text" | "reason_text" | "now" | "today" | "timezone">>,
  Expect<Equal<keyof SendAnswer["message"], "id" | "at" | "day" | "time">>,
  Expect<Equal<SendAnswer["owner"], "ai" | "queue" | "person">>,
  Expect<Equal<Api["ConversationReturned"]["owner"], "ai">>,
  // Every write says which last message the person saw.
  Expect<Equal<Api["ApprovalApproveRequest"]["last_seen_message_id"], string>>,
  Expect<Equal<Api["ApprovalEditRequest"]["last_seen_message_id"], string>>,
  Expect<Equal<Api["ApprovalRejectRequest"]["last_seen_message_id"], string>>,
  Expect<Equal<Api["ConversationMessageCreate"]["last_seen_message_id"], string>>,
  Expect<Equal<Api["ConversationReturnRequest"]["last_seen_message_id"], string>>,
  // What may be left out: a caller that says nothing says that nobody was told.
  Expect<Equal<Api["ApprovalApproveRequest"]["send_unconfirmed_seen"], boolean | undefined>>,
  Expect<Equal<Api["ApprovalEditRequest"]["send_unconfirmed_seen"], boolean | undefined>>,
  // The states a screen tells apart.
  Expect<
    Equal<
      Api["ApprovalDetail"]["state"],
      "waiting" | "sent" | "rejected" | "expired" | "not_delivered" | "cancelled"
    >
  >,
  Expect<Equal<Api["ApprovalDecision"]["state"], "sent" | "not_delivered">>,
  Expect<Equal<Api["ApprovalRejection"]["next"], "new_answer_coming" | "none" | "with_me">>,
  Expect<Equal<Api["ApprovalSummary"]["kind"], "reply" | "agenda" | "money">>,
  Expect<Equal<Api["ApprovalSummary"]["reply_until"], string | null>>,
  Expect<Equal<Api["ApprovalDetail"]["decided_by_me"], boolean>>,
  Expect<Equal<Api["ApprovalPermission"]["allowed"], boolean>>,
  Expect<Equal<Api["ConversationDetail"]["owner"], "ai" | "queue" | "person">>,
  Expect<Equal<Api["ConversationDetail"]["pending_approval_id"], string | null>>,
  Expect<Equal<Api["ConversationMessage"]["from"], "customer" | "ai" | "person">>,
  Expect<Equal<Api["ConversationMessage"]["text"], string | null>>,
  Expect<Equal<Api["ApprovalAction"]["service"], Api["AgendaService"] | null>>,
  Expect<Equal<Api["ApprovalAction"]["professional"], Api["AgendaProfessional"] | null>>,
  // The older answer of an approval says when the channel refused the message.
  Expect<Equal<Api["ExecutionApprovalResult"]["status"], "done" | "error">>,
];
