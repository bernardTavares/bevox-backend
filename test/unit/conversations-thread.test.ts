/**
 * Unit test — the rules of one message of a conversation, without a database
 * (`src/modules/conversations/thread.ts`), and who has a conversation
 * (`waiting.ts`).
 *
 * What it holds: who spoke is read from the direction and from the sender a
 * person's message is stored with, and from nothing else; a media is answered
 * by its kind only; a person is shown by a first name, never a whole one; and
 * a message is answered field by field, with the day and the time of the
 * business.
 */
import { describe, expect, it } from "vitest";

import {
  THREAD_PAGE_SIZE,
  editedAnswerSender,
  firstName,
  mediaKind,
  messageFrom,
  personSender,
  toConversationMessage,
  type ThreadMessage,
} from "@/modules/conversations/thread.js";
import { conversationOwner } from "@/modules/conversations/waiting.js";

const MEMBERSHIP = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e01";

describe("who spoke", () => {
  it("the customer wrote every incoming message, whatever its sender says", () => {
    expect(messageFrom("incoming", null, null)).toEqual({ from: "customer", membershipId: null });
    expect(messageFrom("incoming", "person", MEMBERSHIP)).toEqual({
      from: "customer",
      membershipId: null,
    });
  });

  it("an outgoing message is the AI's unless its sender says a person wrote it", () => {
    expect(messageFrom("outgoing", "ai", null)).toEqual({ from: "ai", membershipId: null });
    expect(messageFrom("outgoing", null, null)).toEqual({ from: "ai", membershipId: null });
    expect(messageFrom("outgoing", "person", MEMBERSHIP)).toEqual({
      from: "person",
      membershipId: MEMBERSHIP,
    });
  });

  it("a person with no membership, or one that is no id, is not believed", () => {
    expect(messageFrom("outgoing", "person", null).from).toBe("ai");
    expect(messageFrom("outgoing", "person", "not-an-id").from).toBe("ai");
    expect(messageFrom("outgoing", "person", `${MEMBERSHIP}' OR 1=1`).from).toBe("ai");
  });

  it("an answer a person edited is that person's, and still says which answer it was", () => {
    const sender = editedAnswerSender(MEMBERSHIP, "execution-1");
    expect(sender).toEqual({
      actor: "person",
      membership_id: MEMBERSHIP,
      execution_id: "execution-1",
    });
    expect(messageFrom("outgoing", sender.actor, sender.membership_id).from).toBe("person");
  });

  it("one stored as the AI's, that the trail says a person edited, is a person's", () => {
    expect(messageFrom("outgoing", "ai", MEMBERSHIP, true)).toEqual({
      from: "person",
      membershipId: MEMBERSHIP,
    });
    // Edited before the trail named who: a person all the same, with nobody to name.
    for (const nobody of [null, "not-an-id"]) {
      expect(messageFrom("outgoing", "ai", nobody, true)).toEqual({
        from: "person",
        membershipId: null,
      });
    }
    // What the trail does not say was edited stays the AI's, and the customer's stays the customer's.
    expect(messageFrom("outgoing", "ai", null, false).from).toBe("ai");
    expect(messageFrom("incoming", null, MEMBERSHIP, true).from).toBe("customer");
  });

  it("a person's message is stored with the membership, and read back as that person's", () => {
    const sender = personSender(MEMBERSHIP);
    expect(sender).toEqual({ actor: "person", membership_id: MEMBERSHIP });
    expect(messageFrom("outgoing", sender.actor, sender.membership_id)).toEqual({
      from: "person",
      membershipId: MEMBERSHIP,
    });
  });
});

describe("the kind of a media", () => {
  it("is read from the type the channel declared", () => {
    expect(mediaKind("image/jpeg")).toBe("image");
    expect(mediaKind("IMAGE/PNG")).toBe("image");
    expect(mediaKind("image/webp")).toBe("sticker");
    expect(mediaKind("audio/ogg; codecs=opus")).toBe("audio");
    expect(mediaKind("video/mp4")).toBe("video");
    expect(mediaKind("application/pdf")).toBe("document");
  });

  it("is a document for anything else, and for no type", () => {
    expect(mediaKind("application/octet-stream")).toBe("document");
    expect(mediaKind("")).toBe("document");
    expect(mediaKind(null)).toBe("document");
  });
});

describe("the name a person is shown by", () => {
  it("is the first name only", () => {
    expect(firstName("Helena Synthetic Prado")).toBe("Helena");
    expect(firstName("  Helena   Prado ")).toBe("Helena");
    expect(firstName("Helena")).toBe("Helena");
  });

  it("is none for no name, an empty one, or a deleted account", () => {
    expect(firstName(null)).toBeNull();
    expect(firstName("   ")).toBeNull();
    expect(firstName("account_deleted")).toBeNull();
  });
});

describe("a message, as a route answers it", () => {
  const names = new Map<string, string | null>([[MEMBERSHIP, "Helena"]]);
  const message = (over: Partial<ThreadMessage>): ThreadMessage => ({
    id: "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4f21",
    from: "customer",
    membershipId: null,
    text: "a synthetic sentence",
    media: null,
    at: new Date("2027-01-05T17:31:00.000Z"),
    recordedAt: new Date("2027-01-05T17:31:00.400Z"),
    ...over,
  });

  it("has exactly the fields of the contract, with the business's day and time", () => {
    expect(toConversationMessage(message({}), "America/Sao_Paulo", names, MEMBERSHIP)).toEqual({
      id: "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4f21",
      from: "customer",
      person_name: null,
      by_me: false,
      text: "a synthetic sentence",
      media: null,
      at: "2027-01-05T17:31:00.000Z",
      day: "2027-01-05",
      time: "14:31",
    });
  });

  it("says which messages are the reader's own, and never by an id", () => {
    const mine = (over: Partial<ThreadMessage>, reader: string | null = MEMBERSHIP) =>
      toConversationMessage(message(over), "UTC", names, reader);
    const written = { from: "person", membershipId: MEMBERSHIP } as const;
    expect(mine(written).by_me).toBe(true);
    expect(JSON.stringify(mine(written))).not.toContain(MEMBERSHIP);
    // A colleague's, one read by somebody with no membership, the customer's and the AI's.
    expect(mine(written, "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e09").by_me).toBe(false);
    expect(mine(written, null).by_me).toBe(false);
    expect(mine({ from: "customer" }, null).by_me).toBe(false);
    expect(mine({ from: "ai", membershipId: MEMBERSHIP }).by_me).toBe(false);
  });

  it("names a person, and nobody else", () => {
    const view = (over: Partial<ThreadMessage>) =>
      toConversationMessage(message(over), "UTC", names, null).person_name;
    expect(view({ from: "person", membershipId: MEMBERSHIP })).toBe("Helena");
    // A membership whose name was not read (another organization's, a deleted account).
    expect(
      view({ from: "person", membershipId: "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e09" }),
    ).toBeNull();
    // A person's, with nobody to name: no name, and nobody's own.
    expect(view({ from: "person", membershipId: null })).toBeNull();
    // The name is of who wrote as a person: never put on the customer's or the AI's message.
    expect(view({ from: "customer", membershipId: MEMBERSHIP })).toBeNull();
    expect(view({ from: "ai", membershipId: MEMBERSHIP })).toBeNull();
  });

  it("shows fifty messages a page", () => {
    expect(THREAD_PAGE_SIZE).toBe(50);
  });
});

describe("who has a conversation", () => {
  it("the AI, a person of the team, or nobody in particular", () => {
    expect(conversationOwner("ai")).toBe("ai");
    expect(conversationOwner("user")).toBe("person");
    expect(conversationOwner("queue")).toBe("queue");
  });

  it("an owner this server does not know is never the AI", () => {
    expect(conversationOwner("")).toBe("queue");
    expect(conversationOwner("something")).toBe("queue");
  });
});
