/**
 * Configuração tipada do bevox-backend.
 *
 * Contrato: todas as variáveis de ambiente que o serviço consome passam por
 * este schema Zod antes de serem usadas em qualquer ponto do código. Não
 * existe `process.env.X` espalhado pelo runtime — apenas `env().X`.
 *
 * Referências:
 *  - .env.example (lista canônica de variáveis)
 *  - PRD bevox-backend §11/§12/§13
 *  - ADR-013 (Clerk client-final auth + staff JWT), observabilidade
 */

import { config as loadDotenv } from "dotenv";
import { z } from "zod";

// Carrega .env primeiro, depois .env.local (override). Idempotente: se o
// arquivo não existir, dotenv silencia. NODE_ENV=test pula para evitar
// poluição em testes.
if (process.env.NODE_ENV !== "test") {
  loadDotenv({ path: ".env" });
  loadDotenv({ path: ".env.local", override: true });
}

// ---------------------------------------------------------------------------
// Sub-schemas
// ---------------------------------------------------------------------------

const NodeEnvSchema = z.enum(["development", "test", "staging", "production"]);
const LogLevelSchema = z.enum(["trace", "debug", "info", "warn", "error", "fatal"]);

// String "vazia ou ausente" → undefined; string preenchida → trim. Útil para
// permitir valores em branco em dev sem quebrar `z.url()` etc.
const optionalString = z
  .string()
  .transform((v) => v.trim())
  .transform((v) => (v.length === 0 ? undefined : v))
  .optional();

// Same as `optionalString`, then checked as an http(s) URL when present.
const optionalHttpUrl = z
  .string()
  .transform((v) => v.trim())
  .transform((v) => (v.length === 0 ? undefined : v))
  .pipe(z.url({ protocol: /^https?$/ }).optional())
  .optional();

// A secret of at least 32 characters, or undefined when empty or absent.
const optionalSecret32 = z
  .string()
  .transform((v) => v.trim())
  .transform((v) => (v.length === 0 ? undefined : v))
  .pipe(z.string().min(32, "must have at least 32 characters").optional())
  .optional();

// An integer within [min, max]; empty or absent gives the default.
function boundedInt(min: number, max: number, fallback: number) {
  return z.preprocess(
    (v) => (typeof v === "string" && v.trim().length === 0 ? undefined : v),
    z.coerce.number().int().min(min).max(max).default(fallback),
  );
}

// A boolean that is `fallback` when empty or absent. `z.coerce.boolean()`
// cannot be used: it turns any non-empty text, "false" included, into true.
// Anything that is neither a true alias nor a false alias is refused, so a
// typo never switches a feature silently.
function booleanFlag(fallback: boolean) {
  return z
    .string()
    .optional()
    .transform((raw, ctx) => {
      const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
      if (v.length === 0) return fallback;
      if (v === "true" || v === "1" || v === "yes") return true;
      if (v === "false" || v === "0" || v === "no") return false;
      ctx.addIssue({ code: "custom", message: "must be true or false" });
      return z.NEVER;
    });
}

// The name of a BullMQ queue: `fallback` when empty or absent. The queue
// library refuses a name with a colon.
function queueName(fallback: string) {
  return z.preprocess(
    (v) => (typeof v === "string" && v.trim().length === 0 ? undefined : v),
    z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[^:]+$/, "must not contain a colon")
      .default(fallback),
  );
}

// ---------------------------------------------------------------------------
// Schema principal
// ---------------------------------------------------------------------------

const baseSchema = z.object({
  // Runtime
  NODE_ENV: NodeEnvSchema.default("development"),
  PORT: z.coerce.number().int().positive().max(65535).default(3000),
  LOG_LEVEL: LogLevelSchema.default("info"),

  // Postgres + Redis (obrigatórios em qualquer ambiente)
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),

  // Clerk — autenticação de usuários do produto (ADR-013).
  // JWKS para validar tokens Clerk; webhook secret para verificar Svix.
  CLERK_JWKS_URL: optionalString,
  CLERK_WEBHOOK_SECRET: optionalString,
  // Optional checks of a login token. When set, the token's `iss` must be
  // exactly CLERK_ISSUER, and its `azp` must be present (but for
  // CLERK_ACCEPT_TOKENS_WITHOUT_AZP, below) and one of
  // CLERK_AUTHORIZED_PARTIES (comma-separated origins). Unset: not checked.
  CLERK_ISSUER: optionalString,
  CLERK_AUTHORIZED_PARTIES: z
    .string()
    .optional()
    .transform((raw) => {
      const parties = (raw ?? "")
        .split(",")
        .map((v) => v.trim())
        .filter((v) => v.length > 0);
      return parties.length === 0 ? undefined : parties;
    }),
  // Off by default. On: a login token with no `azp` claim at all (a native
  // app's: its requests carry no Origin) is accepted when it is a session
  // token, with `exp` and `sid`. A token that carries `azp` is held to
  // CLERK_AUTHORIZED_PARTIES all the same. On, the configuration does not
  // load without the issuer, the key set and the parties (refinement below).
  CLERK_ACCEPT_TOKENS_WITHOUT_AZP: booleanFlag(false),
  // Clerk's Backend API (src/modules/team/clerk-client.ts): invitations to an
  // organization's team, and the read of a login's verified e-mail when it is
  // linked to its person. Not required: without the secret key an invitation
  // is recorded as not sent and no login is linked at first use. The key is a
  // secret: never logged, never in an error, a response or a row.
  CLERK_SECRET_KEY: optionalString,
  // Configurable so that tests and local runs can point at a fake Clerk.
  CLERK_API_BASE_URL: z.preprocess(
    (v) => (typeof v === "string" && v.trim().length === 0 ? undefined : v),
    z.url({ protocol: /^https?$/ }).default("https://api.clerk.com"),
  ),
  // Where the invitation's link lands (Clerk's `redirect_url`, sent with the
  // organization's id added as `organization_id`); the page must run the
  // sign-up. Unset: Clerk's own sign-up page.
  CLERK_INVITE_REDIRECT_URL: optionalHttpUrl,

  // Staff auth — autenticação de staff Bevox (HS256, painel staff — ADR-013).
  STAFF_JWT_SECRET: optionalString,
  STAFF_JWT_ACCESS_TTL: z.coerce.number().int().positive().max(86_400).default(900),
  STAFF_REFRESH_TTL_DAYS: z.coerce.number().int().positive().max(90).default(7),
  BCRYPT_COST: z.coerce.number().int().min(4).max(20).default(12),

  // Contrato backend ↔ bevox-harness (PRD §10.4). Base pública dos
  // callbacks que o harness chama de volta ({callback_base_url}).
  HARNESS_CALLBACK_BASE_URL: z.string().url().default("http://localhost:3000"),

  // Orchestration (B2). Janela de buffer (cutoff) antes do dispatch ao
  // harness e modelo LLM default quando agent_configs.default_model = NULL.
  BUFFER_CUTOFF_SECONDS: z.coerce.number().int().positive().max(600).default(45),
  AI_SUGGESTION_TTL_HOURS: z.coerce.number().int().positive().max(8760).default(24),
  DEFAULT_LLM_MODEL: z.string().min(1).default("openai/gpt-4o-mini"),

  // Saúde do harness lida pelo staff (GET /api/v1/staff/harness-health):
  // espera, em segundos, do job mais antigo da fila de despacho acima da qual
  // o estado é `degraded`. Lido por src/config/ops-thresholds.ts.
  HARNESS_QUEUE_WAIT_DEGRADED_SECONDS: z.coerce.number().int().min(1).max(86_400).default(60),

  // Platform alerts (src/modules/alerts). All optional: a channel without
  // its configuration is reported as not configured, never as an error.
  // The bot token and the webhook secret are secrets: they never go to a
  // log, an error message, a route response or a database row.
  ALERT_EVALUATION_CRON: z.string().min(1).default("* * * * *"),
  ALERT_TELEGRAM_BOT_TOKEN: optionalString,
  ALERT_TELEGRAM_CHAT_ID: optionalString,
  // Configurable so that tests and local runs can point at a fake receiver.
  ALERT_TELEGRAM_API_BASE_URL: z.url({ protocol: /^https?$/ }).default("https://api.telegram.org"),
  ALERT_WEBHOOK_URL: optionalHttpUrl,
  // HMAC-SHA256 key of the webhook signature; at least 32 characters.
  ALERT_WEBHOOK_SECRET: z
    .string()
    .transform((v) => v.trim())
    .transform((v) => (v.length === 0 ? undefined : v))
    .pipe(z.string().min(32, "must have at least 32 characters").optional())
    .optional(),
  // Base URL of the staff console; without it a notice carries no link.
  ALERT_CONSOLE_BASE_URL: optionalHttpUrl,
  // Language of the alert text sent to Telegram (the webhook body is not translated).
  ALERT_LANGUAGE: z.enum(["en", "pt-BR"]).default("en"),

  // Embedded access (src/modules/embed): partners ask for one-time codes that
  // open an organization's screens inside their own product. Off unless both
  // secrets are set (`embedEnabled()`); they come together or not at all, and
  // neither is required in production, so an installation that does not use
  // the feature still starts. Secrets: never logged, never in a response.
  EMBED_JWT_SECRET: optionalSecret32,
  EMBED_SERVICE_SECRET: optionalSecret32,
  // Lifetime of a grant code, and of the access token it is redeemed for.
  EMBED_CODE_TTL_SECONDS: boundedInt(10, 600, 60),
  EMBED_ACCESS_TTL_SECONDS: boundedInt(30, 3600, 900),
  // Requests per minute per partner key on the partner routes.
  PARTNER_RATE_LIMIT_PER_MINUTE: boundedInt(1, 10_000, 120),

  // FAQ: how many non-archived items an organization may hold, and how many
  // items one import may carry.
  FAQ_MAX_ITEMS_PER_ORGANIZATION: boundedInt(1, 100_000, 2000),
  FAQ_IMPORT_MAX_ITEMS: boundedInt(1, 5000, 500),
  // How many hours the text of a search that found nothing is kept in the
  // FAQ's waiting line (`faq_unanswered`). The text is customer speech.
  FAQ_UNANSWERED_TEXT_HOURS: boundedInt(1, 168, 24),
  // The search copy the harness keeps of the published FAQ items (harness
  // contract 1.3.0). Off: publishing and archiving send nothing and the
  // index state of an item stays as it is.
  FAQ_INDEX_ENABLED: booleanFlag(true),
  // How long a request waits for its result before it is sent again, and how
  // many times it is sent, the first one included, before the item is marked
  // failed.
  FAQ_INDEX_RETRY_SECONDS: boundedInt(30, 3600, 120),
  FAQ_INDEX_MAX_ATTEMPTS: boundedInt(1, 20, 5),
  // The two knowledge queues, on the Redis of the execution queue. The
  // defaults are the names of the harness contract; the harness must be
  // given the same names.
  KNOWLEDGE_REQUESTS_QUEUE_NAME: queueName("bevox.knowledge.requests"),
  KNOWLEDGE_RESULTS_QUEUE_NAME: queueName("bevox.knowledge.results"),
  // The third knowledge queue, of the long requests (harness contract 1.5.0:
  // generating test questions and running an evaluation round; since 1.6.0,
  // the report of the auditor too). The backend produces it, the harness
  // consumes it, and the results come back on the results queue. The three
  // names must differ.
  KNOWLEDGE_BATCH_QUEUE_NAME: queueName("bevox.knowledge.batch"),
  // The FAQ requests that call a language model on the harness, over the same
  // two queues (harness contract 1.4.0): suggesting an answer, validating a
  // version against the published items, and triaging the searches that
  // found nothing. Off: none of them is made. It does not depend on
  // FAQ_INDEX_ENABLED, and FAQ_INDEX_ENABLED does not depend on it.
  FAQ_AI_ENABLED: booleanFlag(true),
  // How many suggestions and how many validations an organization may ask
  // for in one minute, and how many of its searches are triaged in one day.
  FAQ_AI_SUGGEST_PER_MINUTE: boundedInt(1, 1000, 10),
  FAQ_AI_VALIDATE_PER_MINUTE: boundedInt(1, 1000, 10),
  FAQ_AI_TRIAGE_PER_DAY: boundedInt(1, 100_000, 300),
  // How long a request waits for its result before it is given up: a
  // suggestion or a validation, which a person waits for, and a triage, which
  // nobody does.
  FAQ_AI_REQUEST_TIMEOUT_SECONDS: boundedInt(30, 3600, 120),
  FAQ_AI_TRIAGE_TIMEOUT_SECONDS: boundedInt(60, 7200, 600),
  // How many times the triage of one search is tried, the first one included.
  FAQ_AI_TRIAGE_MAX_ATTEMPTS: boundedInt(1, 10, 2),
  // The test questions of an organization's FAQ and its evaluation rounds
  // (harness contract 1.5.0), which travel on the batch queue. How many
  // generations of test questions an organization may have in one day, and
  // how many rounds of each mode: a full round is evaluated against what is
  // published, a review round with pending changes laid over it.
  FAQ_AI_GENERATE_PER_DAY: boundedInt(1, 1000, 5),
  FAQ_AI_EVALUATION_FULL_PER_DAY: boundedInt(1, 1000, 5),
  FAQ_AI_EVALUATION_REVIEW_PER_DAY: boundedInt(1, 100_000, 100),
  // How long a generation and a round wait for their result before they are
  // given up. Both take minutes.
  FAQ_AI_GENERATE_TIMEOUT_SECONDS: boundedInt(60, 7200, 900),
  FAQ_AI_EVALUATION_TIMEOUT_SECONDS: boundedInt(60, 14_400, 1800),
  // The least and the most test questions of an evaluation. 200 is the most
  // questions one round of the contract carries; the most cannot be below
  // the least.
  FAQ_EVALUATION_MIN_QUESTIONS: boundedInt(1, 200, 50),
  FAQ_EVALUATION_MAX_QUESTIONS: boundedInt(1, 200, 200),
  // The least share of the measured test questions, in percent, that must
  // pass for the FAQ to read as ready (`GET /faq/readiness`).
  FAQ_READINESS_MIN_PASS_RATE: boundedInt(1, 100, 80),
  // The auditor of an organization's FAQ (harness contract 1.6.0), which
  // looks for problems between items: its report, which travels on the batch
  // queue, and the conversation with it. How many reports an organization
  // may ask for in one day, and how many messages it may send the auditor.
  FAQ_AI_AUDIT_PER_DAY: boundedInt(1, 1000, 5),
  FAQ_AI_AUDIT_CHAT_PER_DAY: boundedInt(1, 10_000, 60),
  // How long a report waits for its result before it is given up; it takes
  // minutes. A message to the auditor is a short request: it waits
  // FAQ_AI_REQUEST_TIMEOUT_SECONDS.
  FAQ_AI_AUDIT_TIMEOUT_SECONDS: boundedInt(60, 7200, 900),

  // Google Calendar (C2 — integração calendar provider).
  GOOGLE_CLIENT_ID: optionalString,
  GOOGLE_CLIENT_SECRET: optionalString,
  GOOGLE_REDIRECT_URI: optionalString,
  GOOGLE_WEBHOOK_SECRET: optionalString,
  GOOGLE_TOKEN_ENC_KEY: optionalString,
  CALENDAR_OAUTH_SUCCESS_URL: z
    .string()
    .min(1)
    .default("http://localhost:3000/calendar/settings/google/success"),
  // Base HTTPS pública e roteável que o Google deve alcançar p/
  // webhooks/OAuth callback; domínio verificado. NÃO requiredInProd
  // (segue o precedente CALENDAR_OAUTH_SUCCESS_URL — opcional, documentado):
  // se ausente, armWatch faz fallback p/ HARNESS_CALLBACK_BASE_URL (dev).
  PUBLIC_API_BASE_URL: optionalString,

  // C3 Waitlist — tunables (não requiredInProd: defaults seguros, não
  // bloqueiam boot — precedente CALENDAR_OAUTH_SUCCESS_URL).
  WAITLIST_MATCH_DEAD_LETTER_MAX: z.coerce.number().int().positive().max(50).default(5),
  WAITLIST_MATCH_CRON: z.string().min(1).default("*/5 * * * *"),
  PACKAGE_EXPIRY_CRON: z.string().min(1).default("0 2 * * *"),

  // M5-P2a Item 5a — payment-intent reconcile cron schedule (spec §4.2).
  // Default 4×/day every 6h (intent backlog small em V1; cron picks up
  // stuck PIs that missed webhook delivery / Stripe outage). Env-tunable
  // per Risk-4 backlog-math escalation.
  PAYMENTS_RECONCILE_INTENT_CRON: z.string().min(1).default("0 */6 * * *"),

  // M5-P2a Item 5b — refund.requested reconcile cron schedule (spec §4.2).
  // Default every 2h (refund queue menor que intent + stale threshold 1h
  // → expectativa de turnaround do operador é minutos; cron 2h é defesa
  // contra webhook missed / Stripe outage). Env-tunable per Risk-4.
  PAYMENTS_RECONCILE_REFUND_CRON: z.string().min(1).default("0 */2 * * *"),

  // Payments P1 — Stripe Connect Express (canon ADR-014).
  // Credenciais core: requiredInProd (igual GOOGLE_* core). STRIPE_WEBHOOK_SECRET
  // = o whsec_ do endpoint Stripe Connect-scoped ("Connected accounts").
  STRIPE_SECRET_KEY: optionalString,
  STRIPE_WEBHOOK_SECRET: optionalString,
  STRIPE_PLATFORM_ACCOUNT_ID: optionalString,
  STRIPE_CONNECT_CLIENT_ID: optionalString,
  // Tunables (não requiredInProd: defaults seguros, precedente CALENDAR_OAUTH_SUCCESS_URL).
  PAYMENTS_RECONCILE_STALENESS_MINUTES: z.coerce.number().int().positive().max(1440).default(5),
  PAYMENTS_ONBOARDING_RETURN_URL: z
    .string()
    .min(1)
    .default("http://localhost:3000/settings/payments"),
  // Payments P2 — endpoint webhook platform-scoped (destination charge:
  // payment_intent.*/refund.* chegam no escopo PLATAFORMA, secret distinto
  // do endpoint Connect-scoped do P1; STRIPE_WEBHOOK_SECRET P1 inalterado).
  STRIPE_WEBHOOK_SECRET_PLATFORM: optionalString,
  // Tunable Pix: janela do QR. Default = default Stripe (14400s/4h);
  // range Stripe 10–1209600. Não requiredInProd (default seguro).
  PAYMENTS_PIX_EXPIRES_SECONDS: z.coerce.number().int().min(10).max(1209600).default(14400),

  // M5-P2a Item 9 — AbortSignal threading em deliverToChannel retry sleeps
  // (spec §4.6). Default false em V1 PRESERVA Marco 4 baseline behavior
  // (Risk-1 — Marco 4 baseline preservation gate). Flip true em staging
  // após M5-P2a ship → 1 week stable observation (3 critérios spec §4.6)
  // → prod flip. Quando true + signal threaded ao deliverToChannel, retry
  // sleeps são abortable (graceful shutdown vs até 7s hang per retry cycle).
  RETRY_ABORTABLE: z.coerce.boolean().default(false),

  // Test-seam feature flag. When true, the Clerk auth + organization-scope
  // plugins honor `x-test-clerk-user` / `x-test-clerk-organization` /
  // `x-test-claim-organization` request headers to inject a synthetic
  // principal (used by integration tests to exercise auth-guarded routes
  // without a live JWKS endpoint).
  // Default false — defense-in-depth: simply running the service with
  // NODE_ENV=test (e.g. an operator mistake) is NOT sufficient to enable
  // the seam, and the production refinement below additionally REJECTS
  // any truthy value when NODE_ENV=production.
  //
  // NOTE: `z.coerce.boolean()` cannot be used here because it coerces ANY
  // non-empty string to `true` (including the literal "false"). We parse
  // the truthy aliases explicitly and mirror the same set accepted by the
  // runtime `isTestAuthBypassEnabled()` helper in the plugins.
  TEST_AUTH_BYPASS_ENABLED: z
    .string()
    .optional()
    .transform((raw) => {
      if (typeof raw !== "string") return false;
      const v = raw.trim().toLowerCase();
      return v === "true" || v === "1" || v === "yes";
    }),

  // ----- Marco 4 P1 — bevox-meta-api consumer (ADR-012 first cutover) -----
  // requiredInProd (igual STRIPE_SECRET_KEY): backend é consumer mandatório.
  META_API_BASE_URL: optionalString,
  META_API_APP_ID: optionalString,
  META_API_KEY_ID: optionalString,
  META_API_PRIVATE_KEY_PEM: optionalString,
  AEAD_MASTER_KEY: optionalString, // hex 32 bytes; src/lib/aead.ts valida length
  // M4 P2 — client timeout for POST /v1/messages outbound (12s = 10s meta-api
  // upstream Meta Graph + 2s padding for meta-api DB/serialization overhead).
  META_API_TIMEOUT_MS: optionalString, // ms; numeric string; client parseInt

  // Observabilidade — todos opcionais em dev.
  SENTRY_DSN: optionalString,
  OTEL_EXPORTER_OTLP_ENDPOINT: optionalString,
  OTEL_SERVICE_NAME: z.string().default("bevox-backend"),
});

// ---------------------------------------------------------------------------
// Refinamentos
// ---------------------------------------------------------------------------

const envSchema = baseSchema.superRefine((val, ctx) => {
  // Alert channels: each one is configured in full or not at all.
  const pairs: Array<[keyof typeof val, keyof typeof val]> = [
    ["ALERT_TELEGRAM_BOT_TOKEN", "ALERT_TELEGRAM_CHAT_ID"],
    ["ALERT_WEBHOOK_URL", "ALERT_WEBHOOK_SECRET"],
    // Embedded access: both secrets or neither.
    ["EMBED_JWT_SECRET", "EMBED_SERVICE_SECRET"],
  ];
  for (const [a, b] of pairs) {
    if (val[a] && !val[b]) {
      ctx.addIssue({ code: "custom", path: [b], message: `${b} is required when ${a} is set` });
    }
    if (val[b] && !val[a]) {
      ctx.addIssue({ code: "custom", path: [a], message: `${a} is required when ${b} is set` });
    }
  }

  // The backend produces one knowledge queue and consumes the other: with the
  // same name it would consume its own requests.
  if (val.KNOWLEDGE_REQUESTS_QUEUE_NAME === val.KNOWLEDGE_RESULTS_QUEUE_NAME) {
    ctx.addIssue({
      code: "custom",
      path: ["KNOWLEDGE_RESULTS_QUEUE_NAME"],
      message: "KNOWLEDGE_RESULTS_QUEUE_NAME must differ from KNOWLEDGE_REQUESTS_QUEUE_NAME",
    });
  }
  // The batch queue is a third queue. With the name of the requests queue the
  // long requests would hold the short ones again; with the name of the
  // results queue the backend would consume its own long requests.
  for (const other of ["KNOWLEDGE_REQUESTS_QUEUE_NAME", "KNOWLEDGE_RESULTS_QUEUE_NAME"] as const) {
    if (val.KNOWLEDGE_BATCH_QUEUE_NAME === val[other]) {
      ctx.addIssue({
        code: "custom",
        path: ["KNOWLEDGE_BATCH_QUEUE_NAME"],
        message: `KNOWLEDGE_BATCH_QUEUE_NAME must differ from ${other}`,
      });
    }
  }

  // The most test questions of an evaluation cannot be below the least.
  if (val.FAQ_EVALUATION_MAX_QUESTIONS < val.FAQ_EVALUATION_MIN_QUESTIONS) {
    ctx.addIssue({
      code: "custom",
      path: ["FAQ_EVALUATION_MAX_QUESTIONS"],
      message: "FAQ_EVALUATION_MAX_QUESTIONS must not be below FAQ_EVALUATION_MIN_QUESTIONS",
    });
  }

  // A login token without an authorized party is accepted only where the
  // other checks of a token are all configured, in every NODE_ENV: without
  // the list nothing of `azp` is checked, and without the issuer such a token
  // would be held to the signature and the expiry alone. The message names
  // the variable and carries no value.
  if (val.CLERK_ACCEPT_TOKENS_WITHOUT_AZP) {
    for (const key of ["CLERK_ISSUER", "CLERK_JWKS_URL", "CLERK_AUTHORIZED_PARTIES"] as const) {
      if (!val[key]) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `${key} is required when CLERK_ACCEPT_TOKENS_WITHOUT_AZP is on`,
        });
      }
    }
  }

  // Em produção, restrições adicionais.
  if (val.NODE_ENV === "production") {
    const requiredInProd: Array<keyof typeof val> = [
      "CLERK_JWKS_URL",
      "CLERK_WEBHOOK_SECRET",
      "STAFF_JWT_SECRET",
      "GOOGLE_CLIENT_ID",
      "GOOGLE_CLIENT_SECRET",
      "GOOGLE_REDIRECT_URI",
      "GOOGLE_WEBHOOK_SECRET",
      "GOOGLE_TOKEN_ENC_KEY",
      "STRIPE_SECRET_KEY",
      "META_API_BASE_URL",
      "META_API_APP_ID",
      "META_API_KEY_ID",
      "META_API_PRIVATE_KEY_PEM",
      "AEAD_MASTER_KEY",
      "META_API_TIMEOUT_MS",
      "STRIPE_WEBHOOK_SECRET",
      "STRIPE_PLATFORM_ACCOUNT_ID",
      "STRIPE_CONNECT_CLIENT_ID",
      "STRIPE_WEBHOOK_SECRET_PLATFORM",
    ];
    for (const key of requiredInProd) {
      if (!val[key]) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `${key} é obrigatório em produção`,
        });
      }
    }

    if (val.LOG_LEVEL === "debug" || val.LOG_LEVEL === "trace") {
      ctx.addIssue({
        code: "custom",
        path: ["LOG_LEVEL"],
        message: `LOG_LEVEL=${val.LOG_LEVEL} é proibido em produção (PII risk)`,
      });
    }

    // Defense-in-depth: the test-seam header bypass MUST NOT be activable
    // in production, even if someone sets the env var by mistake.
    if (val.TEST_AUTH_BYPASS_ENABLED) {
      ctx.addIssue({
        code: "custom",
        path: ["TEST_AUTH_BYPASS_ENABLED"],
        message: "TEST_AUTH_BYPASS_ENABLED=true é proibido em produção (auth bypass de teste)",
      });
    }
  }
});

// ---------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------

export type Env = z.infer<typeof envSchema>;

export class EnvValidationError extends Error {
  public readonly issues: Array<{ path: string; message: string }>;

  constructor(issues: Array<{ path: string; message: string }>) {
    const formatted = issues.map((i) => `  - ${i.path}: ${i.message}`).join("\n");
    super(`Configuração de ambiente inválida:\n${formatted}`);
    this.name = "EnvValidationError";
    this.issues = issues;
  }
}

/**
 * Valida e retorna a configuração. Não cacheia — útil em testes e quando
 * é preciso forçar re-leitura. Em runtime use `env()`.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues.map((i) => ({
      path: i.path.join(".") || "<root>",
      message: i.message,
    }));
    throw new EnvValidationError(issues);
  }
  return result.data;
}

let cached: Env | null = null;

/**
 * Singleton da configuração validada — leitura lazy + cache.
 * Falha fatal no primeiro acesso se o ambiente for inválido.
 */
export function env(): Env {
  if (cached === null) {
    cached = loadEnv();
  }
  return cached;
}

/**
 * Whether the embedded access is on: both embed secrets are configured.
 * Without them the partner and embed routes answer 501.
 */
export function embedEnabled(): boolean {
  const cfg = env();
  return Boolean(cfg.EMBED_JWT_SECRET && cfg.EMBED_SERVICE_SECRET);
}

/**
 * What a process says once when it starts, as warnings: one line for each
 * setting that loosens a check. A line names the setting and never a value.
 */
export function startupWarnings(cfg: Env): string[] {
  const warnings: string[] = [];
  if (cfg.CLERK_ACCEPT_TOKENS_WITHOUT_AZP) {
    warnings.push(
      "CLERK_ACCEPT_TOKENS_WITHOUT_AZP is on: a login token without an authorized party is accepted",
    );
  }
  return warnings;
}

/**
 * Reseta o cache. Apenas para uso em testes.
 */
export function __resetEnvCacheForTests(): void {
  cached = null;
}
