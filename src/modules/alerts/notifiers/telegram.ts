/**
 * The Telegram sender: `POST <apiBaseUrl>/bot<token>/sendMessage` with the
 * plain notice text. The token is in the URL path, so no error, log or
 * stored summary may ever hold the URL (see post.ts).
 */

import { type AlertLanguage, renderAlertText } from "../message.js";
import { DEFAULT_ALERT_SEND_TIMEOUT_MS, postAlert } from "./post.js";
import { type AlertNotice, type AlertNotifier, AlertSendError } from "./types.js";

export interface TelegramNotifierConfig {
  botToken?: string | undefined;
  chatId?: string | undefined;
  apiBaseUrl: string;
  language: AlertLanguage;
  consoleBaseUrl?: string | null | undefined;
  timeoutMs?: number;
}

export function createTelegramNotifier(config: TelegramNotifierConfig): AlertNotifier {
  const { botToken, chatId } = config;
  const timeoutMs = config.timeoutMs ?? DEFAULT_ALERT_SEND_TIMEOUT_MS;
  const configured = Boolean(botToken && chatId);

  return {
    channel: "telegram",
    configured,
    async send(notice: AlertNotice): Promise<void> {
      if (!botToken || !chatId) throw new AlertSendError("not_configured");
      const text = renderAlertText(notice, {
        language: config.language,
        consoleBaseUrl: config.consoleBaseUrl ?? null,
      });
      const base = config.apiBaseUrl.replace(/\/+$/, "");
      await postAlert({
        url: `${base}/bot${botToken}/sendMessage`,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
        timeoutMs,
      });
    },
  };
}
