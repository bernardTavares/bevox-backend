/**
 * What an alert notice is, and what a channel that sends it must do.
 *
 * A notice is made only of numbers, rule kinds and an organization's name
 * and id: it never carries customer text.
 */

import type { AlertChannel, AlertRuleKind, AlertRuleScope, AlertThresholdUnit } from "../rules.js";

export type AlertNoticeKind = "fired" | "resolved" | "test";

export interface AlertNotice {
  kind: AlertNoticeKind;
  alertId: string | null; // null in a test notice
  ruleKind: AlertRuleKind;
  scope: AlertRuleScope;
  organization: { id: string; name: string } | null;
  /** The measured value; null in a test notice. */
  value: number | null;
  threshold: number;
  thresholdUnit: AlertThresholdUnit;
  windowMinutes: number | null;
  at: Date;
}

export interface AlertSendOptions {
  /**
   * The id of this delivery (the `alert_deliveries` row), sent as the
   * webhook body's `id`. When absent, the webhook makes a new UUIDv7.
   * Telegram ignores it.
   */
  deliveryId?: string;
}

export interface AlertNotifier {
  readonly channel: AlertChannel;
  readonly configured: boolean;
  /** Resolves when the receiver accepted the notice; rejects with AlertSendError. */
  send(notice: AlertNotice, options?: AlertSendOptions): Promise<void>;
}

/**
 * `summary` is safe to store and to show: "HTTP 500", "timeout", "network",
 * "not_configured". It never holds a URL, a token, a secret or the text of
 * the underlying error, and the error has no `cause`.
 */
export class AlertSendError extends Error {
  constructor(public readonly summary: string) {
    super(summary);
    this.name = "AlertSendError";
  }
}
