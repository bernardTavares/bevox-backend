/**
 * The text of an alert notice (sent to Telegram) and the body of the
 * webhook. Pure: no environment, no clock, no I/O.
 *
 * The text is plain, one piece of information per line, in English or in
 * Portuguese (ALERT_LANGUAGE). The webhook body is not translated. Both are
 * built only from numbers, rule kinds and an organization's name and id.
 */

import type { AlertNotice, AlertNoticeKind } from "./notifiers/types.js";
import type { AlertRuleKind, AlertRuleScope, AlertThresholdUnit } from "./rules.js";

export type AlertLanguage = "en" | "pt-BR";

interface Labels {
  states: Record<AlertNoticeKind, string>;
  rules: Record<AlertRuleKind, string>;
  scope: string;
  scopes: Record<AlertRuleScope, string>;
  value: string;
  threshold: string;
  window: string;
  at: string;
  console: string;
  /** Singular and plural of the units that are words. */
  units: Record<"evaluations" | "minutes", [string, string]>;
  decimalSeparator: string;
}

const LABELS: Record<AlertLanguage, Labels> = {
  en: {
    states: { fired: "FIRED", resolved: "RESOLVED", test: "TEST" },
    rules: {
      dead_letter_spike: "Dead-letter spike",
      error_rate: "Error rate",
      harness_down: "Harness down",
      stuck_window: "Stuck window",
      human_queue_age: "Human queue age",
    },
    scope: "Scope",
    scopes: { platform: "platform", organization: "organization" },
    value: "Value",
    threshold: "Threshold",
    window: "Window",
    at: "At",
    console: "Console",
    units: { evaluations: ["evaluation", "evaluations"], minutes: ["minute", "minutes"] },
    decimalSeparator: ".",
  },
  "pt-BR": {
    states: { fired: "DISPAROU", resolved: "RESOLVEU", test: "TESTE" },
    rules: {
      dead_letter_spike: "Pico de dead-letters",
      error_rate: "Taxa de erro",
      harness_down: "Harness fora do ar",
      stuck_window: "Janela travada",
      human_queue_age: "Espera na fila humana",
    },
    scope: "Escopo",
    scopes: { platform: "plataforma", organization: "organização" },
    value: "Valor",
    threshold: "Limiar",
    window: "Janela",
    at: "Horário",
    console: "Console",
    units: { evaluations: ["avaliação", "avaliações"], minutes: ["minuto", "minutos"] },
    decimalSeparator: ",",
  },
};

/** At most one decimal, with the language's decimal separator. */
function formatNumber(n: number, labels: Labels): string {
  const rounded = Math.round(n * 10) / 10;
  return String(rounded).replace(".", labels.decimalSeparator);
}

/** The bare number, with `%` for a percent: the threshold next to a value. */
function formatBare(n: number, unit: AlertThresholdUnit, labels: Labels): string {
  const text = formatNumber(n, labels);
  return unit === "percent" ? `${text}%` : text;
}

/** The number with its unit: `6`, `8.5%`, `2 evaluations`, `361 minutes`. */
function formatQuantity(n: number, unit: AlertThresholdUnit, labels: Labels): string {
  if (unit === "count" || unit === "percent") return formatBare(n, unit, labels);
  const [singular, plural] = labels.units[unit];
  return `${formatNumber(n, labels)} ${n === 1 ? singular : plural}`;
}

/** UTC, ISO 8601, seconds precision: `2026-12-09T16:21:00Z`. */
function formatUtc(at: Date): string {
  return `${at.toISOString().slice(0, 19)}Z`;
}

/** Keeps a name on one line: control characters become spaces. */
function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
}

/** `<base>/alerts`, without a double slash; null without a base URL. */
export function alertConsoleUrl(consoleBaseUrl: string | null | undefined): string | null {
  if (!consoleBaseUrl) return null;
  return `${consoleBaseUrl.replace(/\/+$/, "")}/alerts`;
}

export interface RenderAlertTextOptions {
  language: AlertLanguage;
  consoleBaseUrl?: string | null;
}

export function renderAlertText(notice: AlertNotice, options: RenderAlertTextOptions): string {
  const labels = LABELS[options.language];
  const lines: string[] = [];

  lines.push(`[${labels.states[notice.kind]}] ${labels.rules[notice.ruleKind]}`);

  const scope = labels.scopes[notice.scope];
  lines.push(
    notice.organization
      ? `${labels.scope}: ${scope} ${oneLine(notice.organization.name)} (${notice.organization.id})`
      : `${labels.scope}: ${scope}`,
  );

  if (notice.value === null) {
    lines.push(
      `${labels.threshold}: ${formatQuantity(notice.threshold, notice.thresholdUnit, labels)}`,
    );
  } else {
    const value = formatQuantity(notice.value, notice.thresholdUnit, labels);
    const threshold = formatBare(notice.threshold, notice.thresholdUnit, labels);
    lines.push(`${labels.value}: ${value} (${labels.threshold.toLowerCase()}: ${threshold})`);
  }

  if (notice.windowMinutes !== null) {
    lines.push(`${labels.window}: ${formatQuantity(notice.windowMinutes, "minutes", labels)}`);
  }

  lines.push(`${labels.at}: ${formatUtc(notice.at)}`);

  const consoleUrl = alertConsoleUrl(options.consoleBaseUrl);
  if (consoleUrl) lines.push(`${labels.console}: ${consoleUrl}`);

  return lines.join("\n");
}

export interface AlertWebhookBody {
  id: string;
  type: `alert.${AlertNoticeKind}`;
  sent_at: string;
  alert: {
    id: string | null;
    rule: AlertRuleKind;
    scope: AlertRuleScope;
    organization: { id: string; name: string } | null;
    value: number | null;
    threshold: number;
    threshold_unit: AlertThresholdUnit;
    window_minutes: number | null;
    console_url: string | null;
  };
}

export interface BuildWebhookBodyOptions {
  deliveryId: string;
  consoleBaseUrl?: string | null;
  sentAt: Date;
}

/** The webhook body: exactly these keys, nothing else. Not translated. */
export function buildWebhookBody(
  notice: AlertNotice,
  options: BuildWebhookBodyOptions,
): AlertWebhookBody {
  return {
    id: options.deliveryId,
    type: `alert.${notice.kind}`,
    sent_at: options.sentAt.toISOString(),
    alert: {
      id: notice.alertId,
      rule: notice.ruleKind,
      scope: notice.scope,
      organization: notice.organization
        ? { id: notice.organization.id, name: notice.organization.name }
        : null,
      value: notice.value,
      threshold: notice.threshold,
      threshold_unit: notice.thresholdUnit,
      window_minutes: notice.windowMinutes,
      console_url: alertConsoleUrl(options.consoleBaseUrl),
    },
  };
}
