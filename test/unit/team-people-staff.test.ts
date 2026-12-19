/**
 * Unit — the staff's search for a person (src/modules/team/people.staff.routes.ts
 * and people.staff.schemas.ts), through a Fastify instance of its own with
 * the real error handler and a logger that writes to memory:
 *
 *  - exactly one of `email` and `person_id`: both, neither, another
 *    parameter, a value out of format, is 400 before the service runs;
 *  - the answer's shape: the person and its memberships in every
 *    organization, each with its effective access; only the declared keys;
 *  - 404 when nobody matches;
 *  - the three staff roles read it;
 *  - **no log line carries the e-mail searched**: not the framework's request
 *    lines (the route serializes its request without the query string), not
 *    the line of a refusal.
 *
 * The staff guard is a stand-in that records the roles it is asked for; the
 * service is replaced.
 */
import { Writable } from "node:stream";

import fastify, { type FastifyInstance, type preHandlerHookHandler } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const svc = vi.hoisted(() => ({ searchPerson: vi.fn() }));
vi.mock("@/modules/team/service.js", () => svc);

import { errorHandler } from "@/bootstrap/error-handler.js";
import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";
import { STAFF_PEOPLE_PATH, staffPeopleRoutes } from "@/modules/team/people.staff.routes.js";
import { StaffPersonSchema, toStaffPerson } from "@/modules/team/people.staff.schemas.js";
import type { StaffPersonView } from "@/modules/team/service.js";
import { errors } from "@/shared/errors.js";

const PERSON = "00000000-0000-7000-8000-0000000000a1";
const ORG_A = "00000000-0000-7000-8000-0000000000c1";
const ORG_B = "00000000-0000-7000-8000-0000000000c2";
const M_A = "00000000-0000-7000-8000-0000000000b1";
const M_B = "00000000-0000-7000-8000-0000000000b2";
const STAFF_ID = "00000000-0000-7000-8000-0000000000f1";
const EMAIL = "searched.person@example.com";
const NAME = "Searched Testperson";
const PHONE = "+00 0000 0001";

const reception = PLATFORM_PROFILES.find((p) => p.key === "reception")!;
const admin = PLATFORM_PROFILES.find((p) => p.key === "admin")!;

function view(): StaffPersonView {
  return {
    person: { id: PERSON, name: NAME, email: EMAIL, phone: PHONE, login_linked: true },
    memberships: [
      {
        membership: {
          organization_id: ORG_A,
          organization_name: "Example A",
          membership_id: M_A,
          role: "operator",
          status: "active",
          business_function: "Desk",
          adjustments: {},
          profile: {
            id: reception.id,
            key: "reception",
            name: reception.name,
            role: "operator",
            modules: reception.modules.map((m) => ({ module: m.module, hidden: [...m.hidden] })),
          },
        },
        access: { role: "operator", modules: [{ module: "faq", hidden: ["faq.import"] }] },
      },
      {
        membership: {
          organization_id: ORG_B,
          organization_name: "Example B",
          membership_id: M_B,
          role: "admin",
          status: "invited",
          business_function: null,
          adjustments: {},
          profile: {
            id: admin.id,
            key: "admin",
            name: admin.name,
            role: "admin",
            modules: admin.modules.map((m) => ({ module: m.module, hidden: [...m.hidden] })),
          },
        },
        access: { role: "admin", modules: [{ module: "team", hidden: [] }] },
      },
    ],
  };
}

let app: FastifyInstance;
let lines: string[];
let askedRoles: unknown[];
let staffRole: "bevox_admin" | "bevox_support" | "bevox_observer";

beforeEach(async () => {
  svc.searchPerson.mockReset();
  svc.searchPerson.mockResolvedValue(view());
  lines = [];
  askedRoles = [];
  staffRole = "bevox_observer";
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString("utf8"));
      done();
    },
  });
  app = fastify({ logger: { level: "trace", stream } });
  app.decorate("requireStaff", (opts?: { roles?: unknown[] }): preHandlerHookHandler => {
    askedRoles.push(opts?.roles);
    return async (req) => {
      (req as unknown as { staff: unknown }).staff = { staff_id: STAFF_ID, role: staffRole };
    };
  });
  app.setErrorHandler(errorHandler);
  await app.register(staffPeopleRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

const get = (query: string) => app.inject({ method: "GET", url: `${STAFF_PEOPLE_PATH}${query}` });

/** Every log line written so far, as one text. */
const logged = () => lines.join("");

describe("GET /api/v1/staff/people", () => {
  it("is open to the three staff roles", () => {
    expect(askedRoles).toEqual([["bevox_admin", "bevox_support", "bevox_observer"]]);
  });

  it("by e-mail: the person and its memberships in every organization", async () => {
    const res = await get(`?email=${encodeURIComponent(EMAIL)}`);
    expect(res.statusCode, res.body).toBe(200);
    expect(svc.searchPerson).toHaveBeenCalledWith({ email: EMAIL });
    const body = res.json();
    expect(StaffPersonSchema.parse(body)).toEqual(body);
    expect(body).toEqual(toStaffPerson(view()));
    expect(body).toMatchObject({
      id: PERSON,
      name: NAME,
      email: EMAIL,
      phone: PHONE,
      login_linked: true,
    });
    expect(body.memberships).toEqual([
      {
        organization_id: ORG_A,
        organization_name: "Example A",
        membership_id: M_A,
        role: "operator",
        status: "active",
        profile: { id: reception.id, key: "reception", name: reception.name },
        business_function: "Desk",
        access: { role: "operator", modules: ["faq"], hidden: ["faq.import"] },
      },
      {
        organization_id: ORG_B,
        organization_name: "Example B",
        membership_id: M_B,
        role: "admin",
        status: "invited",
        profile: { id: admin.id, key: "admin", name: admin.name },
        business_function: null,
        access: { role: "admin", modules: ["team"], hidden: [] },
      },
    ]);
  });

  it("the e-mail is trimmed; by id too", async () => {
    await get(`?email=${encodeURIComponent(`  ${EMAIL} `)}`);
    expect(svc.searchPerson).toHaveBeenLastCalledWith({ email: EMAIL });
    const res = await get(`?person_id=${PERSON}`);
    expect(res.statusCode).toBe(200);
    expect(svc.searchPerson).toHaveBeenLastCalledWith({ personId: PERSON });
  });

  it("exactly one of the two: anything else is 400 before the service", async () => {
    for (const query of [
      "",
      `?email=${encodeURIComponent(EMAIL)}&person_id=${PERSON}`,
      "?email=not-an-email",
      "?person_id=nope",
      "?q=Searched",
      `?name=${encodeURIComponent(NAME)}`,
      `?email=${encodeURIComponent(EMAIL)}&q=x`,
      `?email=${encodeURIComponent(EMAIL)}&email=${encodeURIComponent(EMAIL)}`,
    ]) {
      const res = await get(query);
      expect(res.statusCode, query).toBe(400);
      expect(res.json().error.code, query).toBe("INVALID_INPUT");
    }
    expect(svc.searchPerson).not.toHaveBeenCalled();
  });

  it("404 when nobody matches", async () => {
    svc.searchPerson.mockRejectedValue(errors.notFound("Person"));
    const res = await get(`?email=${encodeURIComponent(EMAIL)}`);
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain(EMAIL);
  });

  it("no log line carries the e-mail searched, found, refused or not found", async () => {
    await get(`?email=${encodeURIComponent(EMAIL)}`);
    await get(`?email=${encodeURIComponent(EMAIL)}&person_id=${PERSON}`);
    svc.searchPerson.mockRejectedValue(errors.notFound("Person"));
    await get(`?email=${encodeURIComponent(EMAIL)}`);

    const text = logged();
    // The framework logged the requests, by their path.
    expect(text).toContain("incoming request");
    expect(text).toContain(`"url":"${STAFF_PEOPLE_PATH}"`);
    for (const form of [EMAIL, encodeURIComponent(EMAIL), "searched.person"]) {
      expect(text, form).not.toContain(form);
    }
  });
});
