import { describe, expect, it } from "vitest";

import { EnvValidationError, loadEnv } from "@/config/env.js";

/**
 * The alert variables: all optional, with two pairing rules (Telegram token
 * and chat id together, webhook URL and secret together) and a minimum
 * length for the webhook secret. Values are obviously fake.
 */

const base = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://localhost/db",
  REDIS_URL: "redis://localhost:6379",
} as const;

const BOT_TOKEN = "test-bot-token";
const CHAT_ID = "-1000000000000";
const WEBHOOK_URL = "https://hooks.example.com/bevox-alerts";
const WEBHOOK_SECRET = "test-webhook-secret-0123456789abcdef";

function load(extra: Record<string, string>) {
  return loadEnv({ ...base, ...extra } as unknown as NodeJS.ProcessEnv);
}

function issuePaths(extra: Record<string, string>): string[] {
  try {
    load(extra);
  } catch (err) {
    expect(err).toBeInstanceOf(EnvValidationError);
    return (err as EnvValidationError).issues.map((i) => i.path);
  }
  throw new Error("loadEnv should have thrown");
}

describe("env schema — alerts", () => {
  it("with no alert variable, the defaults hold and the rest is absent", () => {
    const cfg = load({});
    expect(cfg.ALERT_EVALUATION_CRON).toBe("* * * * *");
    expect(cfg.ALERT_TELEGRAM_API_BASE_URL).toBe("https://api.telegram.org");
    expect(cfg.ALERT_LANGUAGE).toBe("en");
    expect(cfg.ALERT_TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(cfg.ALERT_TELEGRAM_CHAT_ID).toBeUndefined();
    expect(cfg.ALERT_WEBHOOK_URL).toBeUndefined();
    expect(cfg.ALERT_WEBHOOK_SECRET).toBeUndefined();
    expect(cfg.ALERT_CONSOLE_BASE_URL).toBeUndefined();
  });

  it("an empty value counts as absent", () => {
    const cfg = load({
      ALERT_TELEGRAM_BOT_TOKEN: "",
      ALERT_TELEGRAM_CHAT_ID: "",
      ALERT_WEBHOOK_URL: "",
      ALERT_WEBHOOK_SECRET: "",
      ALERT_CONSOLE_BASE_URL: "",
    });
    expect(cfg.ALERT_TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(cfg.ALERT_WEBHOOK_URL).toBeUndefined();
    expect(cfg.ALERT_CONSOLE_BASE_URL).toBeUndefined();
  });

  it("accepts both channels fully set, with pt-BR and a console base URL", () => {
    const cfg = load({
      ALERT_EVALUATION_CRON: "*/2 * * * *",
      ALERT_TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      ALERT_TELEGRAM_CHAT_ID: CHAT_ID,
      ALERT_TELEGRAM_API_BASE_URL: "http://127.0.0.1:8081",
      ALERT_WEBHOOK_URL: WEBHOOK_URL,
      ALERT_WEBHOOK_SECRET: WEBHOOK_SECRET,
      ALERT_CONSOLE_BASE_URL: "https://console.example.com",
      ALERT_LANGUAGE: "pt-BR",
    });
    expect(cfg.ALERT_EVALUATION_CRON).toBe("*/2 * * * *");
    expect(cfg.ALERT_TELEGRAM_BOT_TOKEN).toBe(BOT_TOKEN);
    expect(cfg.ALERT_TELEGRAM_CHAT_ID).toBe(CHAT_ID);
    expect(cfg.ALERT_TELEGRAM_API_BASE_URL).toBe("http://127.0.0.1:8081");
    expect(cfg.ALERT_WEBHOOK_URL).toBe(WEBHOOK_URL);
    expect(cfg.ALERT_WEBHOOK_SECRET).toBe(WEBHOOK_SECRET);
    expect(cfg.ALERT_CONSOLE_BASE_URL).toBe("https://console.example.com");
    expect(cfg.ALERT_LANGUAGE).toBe("pt-BR");
  });

  it("refuses a bot token without a chat id", () => {
    expect(issuePaths({ ALERT_TELEGRAM_BOT_TOKEN: BOT_TOKEN })).toContain("ALERT_TELEGRAM_CHAT_ID");
  });

  it("refuses a chat id without a bot token", () => {
    expect(issuePaths({ ALERT_TELEGRAM_CHAT_ID: CHAT_ID })).toContain("ALERT_TELEGRAM_BOT_TOKEN");
  });

  it("refuses a webhook URL without a secret", () => {
    expect(issuePaths({ ALERT_WEBHOOK_URL: WEBHOOK_URL })).toContain("ALERT_WEBHOOK_SECRET");
  });

  it("refuses a webhook secret without a URL", () => {
    expect(issuePaths({ ALERT_WEBHOOK_SECRET: WEBHOOK_SECRET })).toContain("ALERT_WEBHOOK_URL");
  });

  it("refuses a 31-character webhook secret and accepts a 32-character one", () => {
    const short = "x".repeat(31);
    expect(issuePaths({ ALERT_WEBHOOK_URL: WEBHOOK_URL, ALERT_WEBHOOK_SECRET: short })).toContain(
      "ALERT_WEBHOOK_SECRET",
    );
    const exact = "x".repeat(32);
    const cfg = load({ ALERT_WEBHOOK_URL: WEBHOOK_URL, ALERT_WEBHOOK_SECRET: exact });
    expect(cfg.ALERT_WEBHOOK_SECRET).toBe(exact);
  });

  it("refuses a language other than en and pt-BR", () => {
    expect(issuePaths({ ALERT_LANGUAGE: "fr" })).toContain("ALERT_LANGUAGE");
  });

  it("refuses an empty evaluation cron", () => {
    expect(issuePaths({ ALERT_EVALUATION_CRON: "" })).toContain("ALERT_EVALUATION_CRON");
  });

  it.each(["ALERT_TELEGRAM_API_BASE_URL", "ALERT_WEBHOOK_URL", "ALERT_CONSOLE_BASE_URL"])(
    "refuses an invalid URL in %s",
    (name) => {
      const extra: Record<string, string> = { [name]: "not a url" };
      if (name === "ALERT_WEBHOOK_URL") extra.ALERT_WEBHOOK_SECRET = WEBHOOK_SECRET;
      expect(issuePaths(extra)).toContain(name);
    },
  );
});
