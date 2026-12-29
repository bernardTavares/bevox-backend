/**
 * Sentry bootstrap — DEVE ser o PRIMEIRO import de src/index.ts, antes de
 * qualquer outro módulo da app.
 *
 * Sentry.init no escopo do módulo (não dentro de função) é o contrato do SDK
 * v8+: a inicialização precisa rodar antes dos imports que o SDK
 * auto-instrumenta (http, fastify, pg, ...). Por isso este arquivo lê
 * `process.env` direto — não importa `@/config/env.ts` (que tem side-effects
 * de dotenv/validação) para não inverter a ordem de boot.
 *
 * - SENTRY_DSN vazio/ausente → Sentry.init com dsn falsy é no-op silencioso
 *   (dev/test). Em prod o DSN vem do secret store SOPS via apply.
 * - sendDefaultPii=false → LGPD: coletar IP/user-agent exige base legal + DPA.
 * - tracesSampleRate=0.1 → 10% das transações (barato; ajustável).
 * - beforeSend → every error of an event is said by its class and codes
 *   (`scrubErrorEvent`, `src/shared/error-log.ts`, which imports nothing of
 *   the app): its message may carry a query's parameters.
 * - beforeSend / beforeSendTransaction → of the request, an event keeps the
 *   method, the address without its query and a few named headers
 *   (`scrubEventRequest`, which imports nothing of the app). `sendDefaultPii`
 *   does not see to that: the library adds every header, credentials included.
 *
 * Init de processo restante (OpenTelemetry) + helpers (captureException,
 * Sentry.close) vivem em `@/shared/telemetry.ts`.
 */

import * as Sentry from "@sentry/node";

import { scrubErrorEvent } from "./shared/error-log.js";
import { scrubEventRequest } from "./shared/event-request.js";

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.NODE_ENV,
  sendDefaultPii: false,
  tracesSampleRate: 0.1,
  // No error's message leaves with an event: only its class and codes. The
  // database driver's message is the statement with every parameter. Of the
  // request, only what is named leaves.
  beforeSend: (event, hint) => scrubEventRequest(scrubErrorEvent(event, hint.originalException)),
  // A trace's event describes its request too: never with a credential.
  beforeSendTransaction: (event) => scrubEventRequest(event),
});
