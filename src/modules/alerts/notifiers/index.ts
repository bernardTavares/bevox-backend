/**
 * The alert channels, built from the environment, in a fixed order:
 * telegram, then webhook. A channel without its configuration is still
 * returned, with `configured: false`; its `send` rejects with
 * AlertSendError("not_configured").
 */

import { env } from "@/config/env.js";

import { createTelegramNotifier } from "./telegram.js";
import type { AlertNotifier } from "./types.js";
import { createWebhookNotifier } from "./webhook.js";

export function alertNotifiers(): AlertNotifier[] {
  const cfg = env();
  return [
    createTelegramNotifier({
      botToken: cfg.ALERT_TELEGRAM_BOT_TOKEN,
      chatId: cfg.ALERT_TELEGRAM_CHAT_ID,
      apiBaseUrl: cfg.ALERT_TELEGRAM_API_BASE_URL,
      language: cfg.ALERT_LANGUAGE,
      consoleBaseUrl: cfg.ALERT_CONSOLE_BASE_URL ?? null,
    }),
    createWebhookNotifier({
      url: cfg.ALERT_WEBHOOK_URL,
      secret: cfg.ALERT_WEBHOOK_SECRET,
      consoleBaseUrl: cfg.ALERT_CONSOLE_BASE_URL ?? null,
    }),
  ];
}

export { createTelegramNotifier } from "./telegram.js";
export { createWebhookNotifier } from "./webhook.js";
export {
  type AlertNotice,
  type AlertNoticeKind,
  type AlertNotifier,
  AlertSendError,
  type AlertSendOptions,
} from "./types.js";
