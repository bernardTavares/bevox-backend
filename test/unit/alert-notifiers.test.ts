import { createHmac } from "node:crypto";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { __resetEnvCacheForTests } from "@/config/env.js";
import { buildWebhookBody, renderAlertText } from "@/modules/alerts/message.js";
import { alertNotifiers } from "@/modules/alerts/notifiers/index.js";
import { createTelegramNotifier } from "@/modules/alerts/notifiers/telegram.js";
import { AlertSendError, type AlertNotice } from "@/modules/alerts/notifiers/types.js";
import { createWebhookNotifier } from "@/modules/alerts/notifiers/webhook.js";

/**
 * The two senders, against a node:http server the test starts on port 0 of
 * the loopback address. No request leaves the machine. Every value below is
 * obviously fake.
 */

const BOT_TOKEN = "test-bot-token";
const CHAT_ID = "-1000000000000";
const WEBHOOK_SECRET = "test-webhook-secret-0123456789abcdef";
const CONSOLE = "https://console.example.com";
const SHORT_TIMEOUT_MS = 150;

const NOTICE: AlertNotice = {
  kind: "fired",
  alertId: "01900000-0000-7000-8000-0000000000aa",
  ruleKind: "error_rate",
  scope: "organization",
  organization: { id: "01900000-0000-7000-8000-000000000001", name: "Example Organization" },
  value: 20,
  threshold: 8,
  thresholdUnit: "percent",
  windowMinutes: 60,
  at: new Date("2026-12-09T16:21:00.000Z"),
};

interface Received {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

const servers: Server[] = [];

async function startServer(handler: Handler): Promise<{ baseUrl: string; received: Received[] }> {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      handler(req, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, received };
}

/** A loopback port that nothing listens on: opened on port 0, then closed. */
async function closedPortUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

function answer(status: number, headers: Record<string, string> = {}): Handler {
  return (_req, res) => {
    res.writeHead(status, headers);
    res.end(status === 204 ? undefined : '{"ok":true}');
  };
}

const silent: Handler = () => {
  // Never answers; the connection is destroyed in afterEach.
};

async function rejection(p: Promise<void>): Promise<AlertSendError> {
  const outcome = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(outcome).toBeInstanceOf(AlertSendError);
  return outcome as AlertSendError;
}

/** The error carries only its summary: no secret, no URL, no cause. */
function expectNothingLeaks(err: AlertSendError, forbidden: string[]): void {
  const texts = [err.summary, err.message, String(err), err.stack ?? "", JSON.stringify(err)];
  for (const text of texts) {
    for (const value of forbidden) expect(text).not.toContain(value);
  }
  expect(err.cause).toBeUndefined();
  expect(Object.prototype.hasOwnProperty.call(err, "cause")).toBe(false);
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __resetEnvCacheForTests();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

describe("Telegram notifier", () => {
  function telegram(apiBaseUrl: string, timeoutMs?: number) {
    return createTelegramNotifier({
      botToken: BOT_TOKEN,
      chatId: CHAT_ID,
      apiBaseUrl,
      language: "en",
      consoleBaseUrl: CONSOLE,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }

  it("posts the rendered text to /bot<token>/sendMessage and resolves on 200", async () => {
    const { baseUrl, received } = await startServer(answer(200));
    const notifier = telegram(baseUrl);
    expect(notifier.channel).toBe("telegram");
    expect(notifier.configured).toBe(true);

    await notifier.send(NOTICE);

    expect(received).toHaveLength(1);
    const [req] = received;
    expect(req!.method).toBe("POST");
    expect(req!.url).toBe(`/bot${BOT_TOKEN}/sendMessage`);
    expect(req!.headers["content-type"]).toMatch(/^application\/json/);
    expect(JSON.parse(req!.body)).toEqual({
      chat_id: CHAT_ID,
      text: renderAlertText(NOTICE, { language: "en", consoleBaseUrl: CONSOLE }),
      disable_web_page_preview: true,
    });
  });

  it("renders the text in the configured language", async () => {
    const { baseUrl, received } = await startServer(answer(200));
    const notifier = createTelegramNotifier({
      botToken: BOT_TOKEN,
      chatId: CHAT_ID,
      apiBaseUrl: `${baseUrl}/`,
      language: "pt-BR",
      consoleBaseUrl: null,
    });
    await notifier.send(NOTICE);
    expect(received[0]!.url).toBe(`/bot${BOT_TOKEN}/sendMessage`);
    expect((JSON.parse(received[0]!.body) as { text: string }).text).toBe(
      renderAlertText(NOTICE, { language: "pt-BR", consoleBaseUrl: null }),
    );
  });

  it("rejects a 500 answer with HTTP 500, leaking nothing", async () => {
    const { baseUrl } = await startServer(answer(500));
    const err = await rejection(telegram(baseUrl).send(NOTICE));
    expect(err.summary).toBe("HTTP 500");
    expectNothingLeaks(err, [BOT_TOKEN, baseUrl]);
  });

  it("rejects a server that never answers with timeout, leaking nothing", async () => {
    const { baseUrl } = await startServer(silent);
    const err = await rejection(telegram(baseUrl, SHORT_TIMEOUT_MS).send(NOTICE));
    expect(err.summary).toBe("timeout");
    expectNothingLeaks(err, [BOT_TOKEN, baseUrl]);
  });

  it("rejects a closed port with network, leaking nothing", async () => {
    const baseUrl = await closedPortUrl();
    const err = await rejection(telegram(baseUrl, SHORT_TIMEOUT_MS).send(NOTICE));
    expect(err.summary).toBe("network");
    expectNothingLeaks(err, [BOT_TOKEN, baseUrl]);
  });

  it("does not follow a redirect", async () => {
    const { baseUrl, received } = await startServer((req, res) => {
      if (req.url === "/elsewhere") return answer(200)(req, res);
      return answer(302, { Location: "/elsewhere" })(req, res);
    });
    const err = await rejection(telegram(baseUrl).send(NOTICE));
    expect(received).toHaveLength(1);
    expect(err.summary).toBe("network");
    expectNothingLeaks(err, [BOT_TOKEN, baseUrl]);
  });
});

describe("webhook notifier", () => {
  const NOW = new Date("2026-12-09T16:21:07.250Z");
  const NOW_SECONDS = String(Math.floor(NOW.getTime() / 1000));
  const DELIVERY_ID = "01900000-0000-7000-8000-0000000000dd";
  const MADE_ID = "01900000-0000-7000-8000-0000000000ee";

  function webhook(url: string, timeoutMs?: number) {
    return createWebhookNotifier({
      url,
      secret: WEBHOOK_SECRET,
      consoleBaseUrl: CONSOLE,
      now: () => NOW,
      newId: () => MADE_ID,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }

  it("posts the signed webhook body and resolves on 204", async () => {
    const { baseUrl, received } = await startServer(answer(204));
    const notifier = webhook(`${baseUrl}/hooks/bevox`);
    expect(notifier.channel).toBe("webhook");
    expect(notifier.configured).toBe(true);

    await notifier.send(NOTICE, { deliveryId: DELIVERY_ID });

    expect(received).toHaveLength(1);
    const [req] = received;
    expect(req!.method).toBe("POST");
    expect(req!.url).toBe("/hooks/bevox");
    expect(req!.headers["content-type"]).toBe("application/json");

    const expectedBody = buildWebhookBody(NOTICE, {
      deliveryId: DELIVERY_ID,
      consoleBaseUrl: CONSOLE,
      sentAt: NOW,
    });
    expect(req!.body).toBe(JSON.stringify(expectedBody));

    const timestamp = req!.headers["x-bevox-timestamp"];
    expect(timestamp).toBe(NOW_SECONDS);
    const signature = createHmac("sha256", WEBHOOK_SECRET)
      .update(`${String(timestamp)}.${req!.body}`)
      .digest("hex");
    expect(req!.headers["x-bevox-signature"]).toBe(`sha256=${signature}`);
  });

  it("makes a delivery id when the caller passes none", async () => {
    const { baseUrl, received } = await startServer(answer(200));
    await webhook(baseUrl).send(NOTICE);
    expect((JSON.parse(received[0]!.body) as { id: string }).id).toBe(MADE_ID);
  });

  it("makes a UUIDv7 delivery id by default", async () => {
    const { baseUrl, received } = await startServer(answer(200));
    await createWebhookNotifier({ url: baseUrl, secret: WEBHOOK_SECRET }).send(NOTICE);
    const body = JSON.parse(received[0]!.body) as { id: string; alert: { console_url: unknown } };
    expect(body.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(body.alert.console_url).toBeNull();
  });

  it("rejects a 500 answer with HTTP 500, leaking nothing", async () => {
    const { baseUrl } = await startServer(answer(500));
    const err = await rejection(webhook(baseUrl).send(NOTICE, { deliveryId: DELIVERY_ID }));
    expect(err.summary).toBe("HTTP 500");
    expectNothingLeaks(err, [WEBHOOK_SECRET, baseUrl]);
  });

  it("rejects a server that never answers with timeout, leaking nothing", async () => {
    const { baseUrl } = await startServer(silent);
    const err = await rejection(webhook(baseUrl, SHORT_TIMEOUT_MS).send(NOTICE));
    expect(err.summary).toBe("timeout");
    expectNothingLeaks(err, [WEBHOOK_SECRET, baseUrl]);
  });

  it("rejects a closed port with network, leaking nothing", async () => {
    const baseUrl = await closedPortUrl();
    const err = await rejection(webhook(baseUrl, SHORT_TIMEOUT_MS).send(NOTICE));
    expect(err.summary).toBe("network");
    expectNothingLeaks(err, [WEBHOOK_SECRET, baseUrl]);
  });

  it("does not follow a redirect", async () => {
    const { baseUrl, received } = await startServer((req, res) => {
      if (req.url === "/elsewhere") return answer(200)(req, res);
      return answer(302, { Location: "/elsewhere" })(req, res);
    });
    const err = await rejection(webhook(baseUrl).send(NOTICE));
    expect(received).toHaveLength(1);
    expect(err.summary).toBe("network");
    expectNothingLeaks(err, [WEBHOOK_SECRET, baseUrl]);
  });
});

describe("a notifier without configuration", () => {
  it.each([
    [
      "telegram without a token",
      () =>
        createTelegramNotifier({
          chatId: CHAT_ID,
          apiBaseUrl: "https://api.telegram.org",
          language: "en",
        }),
    ],
    [
      "telegram without a chat id",
      () =>
        createTelegramNotifier({
          botToken: BOT_TOKEN,
          apiBaseUrl: "https://api.telegram.org",
          language: "en",
        }),
    ],
    ["webhook without a URL", () => createWebhookNotifier({ secret: WEBHOOK_SECRET })],
    [
      "webhook without a secret",
      () => createWebhookNotifier({ url: "https://hooks.example.com/bevox" }),
    ],
  ])("%s is not configured and rejects with not_configured, sending nothing", async (_, make) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const notifier = make();
    expect(notifier.configured).toBe(false);
    const err = await rejection(notifier.send(NOTICE));
    expect(err.summary).toBe("not_configured");
    expect(fetchSpy).not.toHaveBeenCalled();
    expectNothingLeaks(err, [BOT_TOKEN, WEBHOOK_SECRET]);
  });
});

describe("alertNotifiers", () => {
  function stubBase(): void {
    __resetEnvCacheForTests();
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost:5432/bevox_test");
    vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  }

  it("builds both channels, configured, from an environment that sets them", () => {
    stubBase();
    vi.stubEnv("ALERT_TELEGRAM_BOT_TOKEN", BOT_TOKEN);
    vi.stubEnv("ALERT_TELEGRAM_CHAT_ID", CHAT_ID);
    vi.stubEnv("ALERT_WEBHOOK_URL", "https://hooks.example.com/bevox");
    vi.stubEnv("ALERT_WEBHOOK_SECRET", WEBHOOK_SECRET);

    const notifiers = alertNotifiers();
    expect(notifiers.map((n) => [n.channel, n.configured])).toEqual([
      ["telegram", true],
      ["webhook", true],
    ]);
  });

  it("builds both channels, not configured, from an environment without them", () => {
    stubBase();
    for (const name of [
      "ALERT_TELEGRAM_BOT_TOKEN",
      "ALERT_TELEGRAM_CHAT_ID",
      "ALERT_WEBHOOK_URL",
      "ALERT_WEBHOOK_SECRET",
    ]) {
      vi.stubEnv(name, "");
    }

    const notifiers = alertNotifiers();
    expect(notifiers.map((n) => [n.channel, n.configured])).toEqual([
      ["telegram", false],
      ["webhook", false],
    ]);
  });
});
