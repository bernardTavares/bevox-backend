import { describe, expect, it } from "vitest";

import { type AlertLanguage, buildWebhookBody, renderAlertText } from "@/modules/alerts/message.js";
import type { AlertNotice, AlertNoticeKind } from "@/modules/alerts/notifiers/types.js";
import type { AlertRuleKind } from "@/modules/alerts/rules.js";

/**
 * The notice text (Telegram) and the webhook body. A notice is made only of
 * numbers, rule kinds and an organization's name and id; the fixtures below
 * are synthetic.
 */

const AT = new Date("2026-12-09T16:21:00.123Z");
const AT_TEXT = "2026-12-09T16:21:00Z";
const ORG = { id: "01900000-0000-7000-8000-000000000001", name: "Example Organization" };
const ALERT_ID = "01900000-0000-7000-8000-0000000000aa";
const CONSOLE = "https://console.example.com";

function notice(ruleKind: AlertRuleKind, kind: AlertNoticeKind): AlertNotice {
  const testing = kind === "test";
  switch (ruleKind) {
    case "dead_letter_spike":
      return {
        kind,
        alertId: testing ? null : ALERT_ID,
        ruleKind,
        scope: "platform",
        organization: null,
        value: testing ? null : 6,
        threshold: 5,
        thresholdUnit: "count",
        windowMinutes: 10,
        at: AT,
      };
    case "error_rate":
      return {
        kind,
        alertId: testing ? null : ALERT_ID,
        ruleKind,
        scope: "organization",
        organization: ORG,
        value: testing ? null : 8.4615,
        threshold: 8,
        thresholdUnit: "percent",
        windowMinutes: 60,
        at: AT,
      };
    case "harness_down":
      return {
        kind,
        alertId: testing ? null : ALERT_ID,
        ruleKind,
        scope: "platform",
        organization: null,
        value: testing ? null : 2,
        threshold: 2,
        thresholdUnit: "evaluations",
        windowMinutes: null,
        at: AT,
      };
    case "stuck_window":
      return {
        kind,
        alertId: testing ? null : ALERT_ID,
        ruleKind,
        scope: "platform",
        organization: null,
        value: testing ? null : 361,
        threshold: 360,
        thresholdUnit: "minutes",
        windowMinutes: null,
        at: AT,
      };
    case "human_queue_age":
      return {
        kind,
        alertId: testing ? null : ALERT_ID,
        ruleKind,
        scope: "organization",
        organization: ORG,
        value: testing ? null : 721,
        threshold: 720,
        thresholdUnit: "minutes",
        windowMinutes: null,
        at: AT,
      };
  }
}

/** What each language must show, per rule kind and per state. */
const EXPECTED: Record<
  AlertLanguage,
  {
    states: Record<AlertNoticeKind, string>;
    rules: Record<AlertRuleKind, string>;
    platformScope: string;
    orgScope: string;
    values: Record<AlertRuleKind, string>;
    thresholdOnly: Record<AlertRuleKind, string>;
    windows: Partial<Record<AlertRuleKind, string>>;
    at: string;
    console: string;
  }
> = {
  en: {
    states: { fired: "[FIRED]", resolved: "[RESOLVED]", test: "[TEST]" },
    rules: {
      dead_letter_spike: "Dead-letter spike",
      error_rate: "Error rate",
      harness_down: "Harness down",
      stuck_window: "Stuck window",
      human_queue_age: "Human queue age",
    },
    platformScope: "Scope: platform",
    orgScope: `Scope: organization Example Organization (${ORG.id})`,
    values: {
      dead_letter_spike: "Value: 6 (threshold: 5)",
      error_rate: "Value: 8.5% (threshold: 8%)",
      harness_down: "Value: 2 evaluations (threshold: 2)",
      stuck_window: "Value: 361 minutes (threshold: 360)",
      human_queue_age: "Value: 721 minutes (threshold: 720)",
    },
    thresholdOnly: {
      dead_letter_spike: "Threshold: 5",
      error_rate: "Threshold: 8%",
      harness_down: "Threshold: 2 evaluations",
      stuck_window: "Threshold: 360 minutes",
      human_queue_age: "Threshold: 720 minutes",
    },
    windows: { dead_letter_spike: "Window: 10 minutes", error_rate: "Window: 60 minutes" },
    at: `At: ${AT_TEXT}`,
    console: `Console: ${CONSOLE}/alerts`,
  },
  "pt-BR": {
    states: { fired: "[DISPAROU]", resolved: "[RESOLVEU]", test: "[TESTE]" },
    rules: {
      dead_letter_spike: "Pico de dead-letters",
      error_rate: "Taxa de erro",
      harness_down: "Harness fora do ar",
      stuck_window: "Janela travada",
      human_queue_age: "Espera na fila humana",
    },
    platformScope: "Escopo: plataforma",
    orgScope: `Escopo: organização Example Organization (${ORG.id})`,
    values: {
      dead_letter_spike: "Valor: 6 (limiar: 5)",
      error_rate: "Valor: 8,5% (limiar: 8%)",
      harness_down: "Valor: 2 avaliações (limiar: 2)",
      stuck_window: "Valor: 361 minutos (limiar: 360)",
      human_queue_age: "Valor: 721 minutos (limiar: 720)",
    },
    thresholdOnly: {
      dead_letter_spike: "Limiar: 5",
      error_rate: "Limiar: 8%",
      harness_down: "Limiar: 2 avaliações",
      stuck_window: "Limiar: 360 minutos",
      human_queue_age: "Limiar: 720 minutos",
    },
    windows: { dead_letter_spike: "Janela: 10 minutos", error_rate: "Janela: 60 minutos" },
    at: `Horário: ${AT_TEXT}`,
    console: `Console: ${CONSOLE}/alerts`,
  },
};

const RULE_KINDS: AlertRuleKind[] = [
  "dead_letter_spike",
  "error_rate",
  "harness_down",
  "stuck_window",
  "human_queue_age",
];
const NOTICE_KINDS: AlertNoticeKind[] = ["fired", "resolved", "test"];
const LANGUAGES: AlertLanguage[] = ["en", "pt-BR"];

describe("renderAlertText", () => {
  for (const language of LANGUAGES) {
    for (const ruleKind of RULE_KINDS) {
      for (const kind of NOTICE_KINDS) {
        it(`${language} · ${ruleKind} · ${kind}`, () => {
          const exp = EXPECTED[language];
          const n = notice(ruleKind, kind);

          const withLink = renderAlertText(n, { language, consoleBaseUrl: CONSOLE });
          const lines = withLink.split("\n");

          expect(lines[0]).toBe(`${exp.states[kind]} ${exp.rules[ruleKind]}`);
          expect(lines).toContain(n.organization ? exp.orgScope : exp.platformScope);
          if (kind === "test") {
            expect(lines).toContain(exp.thresholdOnly[ruleKind]);
            expect(lines.some((l) => l.startsWith(exp.values[ruleKind].split(":")[0]!))).toBe(
              false,
            );
          } else {
            expect(lines).toContain(exp.values[ruleKind]);
          }
          const window = exp.windows[ruleKind];
          if (window) expect(lines).toContain(window);
          else
            expect(lines.some((l) => l.startsWith(language === "en" ? "Window" : "Janela:"))).toBe(
              false,
            );
          expect(lines).toContain(exp.at);
          expect(lines[lines.length - 1]).toBe(exp.console);

          const withoutLink = renderAlertText(n, { language, consoleBaseUrl: null });
          expect(withoutLink).not.toContain("Console");
          expect(withoutLink).not.toContain("http");
          expect(withoutLink.split("\n")).toEqual(lines.slice(0, -1));
        });
      }
    }
  }

  it("matches the documented example exactly", () => {
    const text = renderAlertText(notice("harness_down", "fired"), {
      language: "en",
      consoleBaseUrl: CONSOLE,
    });
    expect(text).toBe(
      [
        "[FIRED] Harness down",
        "Scope: platform",
        "Value: 2 evaluations (threshold: 2)",
        `At: ${AT_TEXT}`,
        `Console: ${CONSOLE}/alerts`,
      ].join("\n"),
    );
  });

  it("does not double the slash when the console base URL ends with one", () => {
    const text = renderAlertText(notice("harness_down", "fired"), {
      language: "en",
      consoleBaseUrl: `${CONSOLE}/`,
    });
    expect(text).toContain(`Console: ${CONSOLE}/alerts`);
    expect(text).not.toContain("//alerts");
  });

  it("uses the singular for one evaluation and one minute", () => {
    const n: AlertNotice = { ...notice("harness_down", "fired"), value: 1, threshold: 1 };
    expect(renderAlertText(n, { language: "en" })).toContain("Value: 1 evaluation (threshold: 1)");
    expect(renderAlertText(n, { language: "pt-BR" })).toContain("Valor: 1 avaliação (limiar: 1)");
  });

  it("keeps the organization's name on one line", () => {
    const n: AlertNotice = {
      ...notice("error_rate", "fired"),
      organization: { id: ORG.id, name: "Example\nOrganization\t" },
    };
    const lines = renderAlertText(n, { language: "en" }).split("\n");
    expect(lines).toContain(`Scope: organization Example Organization (${ORG.id})`);
  });
});

describe("buildWebhookBody", () => {
  const SENT_AT = new Date("2026-12-09T16:21:05.000Z");
  const DELIVERY_ID = "01900000-0000-7000-8000-0000000000dd";

  it("has exactly the declared keys", () => {
    const body = buildWebhookBody(notice("error_rate", "fired"), {
      deliveryId: DELIVERY_ID,
      consoleBaseUrl: CONSOLE,
      sentAt: SENT_AT,
    });
    expect(Object.keys(body).sort()).toEqual(["alert", "id", "sent_at", "type"]);
    expect(Object.keys(body.alert).sort()).toEqual(
      [
        "console_url",
        "id",
        "organization",
        "rule",
        "scope",
        "threshold",
        "threshold_unit",
        "value",
        "window_minutes",
      ].sort(),
    );
    expect(Object.keys(body.alert.organization ?? {}).sort()).toEqual(["id", "name"]);
  });

  it("matches the documented example for a platform alert", () => {
    const body = buildWebhookBody(notice("harness_down", "fired"), {
      deliveryId: DELIVERY_ID,
      consoleBaseUrl: `${CONSOLE}/`,
      sentAt: SENT_AT,
    });
    expect(body).toEqual({
      id: DELIVERY_ID,
      type: "alert.fired",
      sent_at: "2026-12-09T16:21:05.000Z",
      alert: {
        id: ALERT_ID,
        rule: "harness_down",
        scope: "platform",
        organization: null,
        value: 2,
        threshold: 2,
        threshold_unit: "evaluations",
        window_minutes: null,
        console_url: `${CONSOLE}/alerts`,
      },
    });
  });

  it("carries the organization, the raw value and the window of an organization alert", () => {
    const body = buildWebhookBody(notice("error_rate", "resolved"), {
      deliveryId: DELIVERY_ID,
      consoleBaseUrl: null,
      sentAt: SENT_AT,
    });
    expect(body.type).toBe("alert.resolved");
    expect(body.alert.scope).toBe("organization");
    expect(body.alert.organization).toEqual(ORG);
    expect(body.alert.value).toBe(8.4615);
    expect(body.alert.threshold_unit).toBe("percent");
    expect(body.alert.window_minutes).toBe(60);
    expect(body.alert.console_url).toBeNull();
  });

  it("marks a test notice, with no alert id and no value", () => {
    const body = buildWebhookBody(notice("stuck_window", "test"), {
      deliveryId: DELIVERY_ID,
      sentAt: SENT_AT,
    });
    expect(body.type).toBe("alert.test");
    expect(body.alert.id).toBeNull();
    expect(body.alert.value).toBeNull();
    expect(body.alert.console_url).toBeNull();
  });
});
