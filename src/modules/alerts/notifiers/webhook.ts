/**
 * The webhook sender: `POST <url>` with the JSON body of buildWebhookBody,
 * signed.
 *
 *   X-Bevox-Timestamp: <unix seconds of the send>
 *   X-Bevox-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">
 *
 * The bytes signed are the bytes sent. A receiver recomputes the HMAC with
 * the shared secret over the raw body and refuses an old timestamp. The
 * secret never goes to an error, a log or a stored summary (see post.ts).
 */

import { createHmac } from "node:crypto";

import { uuidv7 } from "@/shared/uuid.js";

import { buildWebhookBody } from "../message.js";
import { DEFAULT_ALERT_SEND_TIMEOUT_MS, postAlert } from "./post.js";
import {
  type AlertNotice,
  type AlertNotifier,
  AlertSendError,
  type AlertSendOptions,
} from "./types.js";

export interface WebhookNotifierConfig {
  url?: string | undefined;
  secret?: string | undefined;
  consoleBaseUrl?: string | null | undefined;
  timeoutMs?: number;
  /** The clock of the send (body `sent_at` and the timestamp header). */
  now?: () => Date;
  /** Makes the delivery id when the caller passes none. */
  newId?: () => string;
}

export function signWebhookBody(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

export function createWebhookNotifier(config: WebhookNotifierConfig): AlertNotifier {
  const { url, secret } = config;
  const timeoutMs = config.timeoutMs ?? DEFAULT_ALERT_SEND_TIMEOUT_MS;
  const now = config.now ?? (() => new Date());
  const newId = config.newId ?? uuidv7;
  const configured = Boolean(url && secret);

  return {
    channel: "webhook",
    configured,
    async send(notice: AlertNotice, options?: AlertSendOptions): Promise<void> {
      if (!url || !secret) throw new AlertSendError("not_configured");
      const sentAt = now();
      const body = JSON.stringify(
        buildWebhookBody(notice, {
          deliveryId: options?.deliveryId ?? newId(),
          consoleBaseUrl: config.consoleBaseUrl ?? null,
          sentAt,
        }),
      );
      const timestamp = String(Math.floor(sentAt.getTime() / 1000));
      await postAlert({
        url,
        headers: {
          "Content-Type": "application/json",
          "X-Bevox-Timestamp": timestamp,
          "X-Bevox-Signature": signWebhookBody(secret, timestamp, body),
        },
        body,
        timeoutMs,
      });
    },
  };
}
