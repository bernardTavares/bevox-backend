/**
 * Fastify error handler global — converte qualquer Error em JSON canônico
 * conforme PRD bevox-backend §9.4.
 *
 * Mapeamentos:
 *   - AppError                  → usa code/httpStatus/details do próprio
 *   - ZodError                  → INVALID_INPUT com lista de issues
 *   - FST_ERR_VALIDATION        → INVALID_INPUT (Fastify schema validator)
 *   - FST_ERR_CTP_* e JSON inválido → INVALID_INPUT com o status 4xx do
 *     framework (413, 415, 400), sem repetir o corpo na resposta nem no log
 *   - resto                     → INTERNAL (oculta stack para o cliente)
 *
 * A `RATE_LIMITED` error, and an `UPSTREAM_UNAVAILABLE` one that knows it,
 * also says when to try again in the `Retry-After` header, from its own
 * `details.retry_after_seconds`, unless whoever refused the request already
 * set the header (the rate-limit plugin and the login guard do).
 *
 * The log line of a failed request never carries an error's message, only
 * what `errorForLog` says of it (`src/shared/error-log.ts`): the driver's
 * message of a failed query is the statement and its parameters.
 */

import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";

import { errorForLog } from "@/shared/error-log.js";
import { type AppError, type ErrorCode, isAppError } from "@/shared/errors.js";

interface ErrorPayload {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
    request_id: string;
  };
}

function isZodError(err: unknown): err is ZodError {
  return err instanceof ZodError;
}

function isFastifyValidationError(err: unknown): err is FastifyError {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    typeof (err as { code: unknown }).code === "string" &&
    (err as { code: string }).code.startsWith("FST_ERR_VALIDATION")
  );
}

/**
 * A request the framework refused before any handler ran: a body over the
 * route's limit, an empty JSON body, a media type with no parser (Fastify
 * names these `FST_ERR_CTP_*` and gives them a 4xx status), or a body that
 * is not valid JSON (a `SyntaxError` with status 400 and no code).
 */
function isRefusedRequest(err: unknown): err is Error & { statusCode: number } {
  if (!(err instanceof Error)) return false;
  const status = (err as { statusCode?: unknown }).statusCode;
  if (typeof status !== "number" || status < 400 || status > 499) return false;
  const code = (err as { code?: unknown }).code;
  return (
    (typeof code === "string" && code.startsWith("FST_ERR_CTP_")) || err instanceof SyntaxError
  );
}

/**
 * The caller's mistake, answered with the framework's own status. The message
 * is fixed by the status: the framework's text may quote the body, which is
 * never repeated back.
 */
function fromRefusedRequest(
  err: { statusCode: number },
  requestId: string,
): { status: number; body: ErrorPayload } {
  const message =
    err.statusCode === 413
      ? "Request body is too large"
      : err.statusCode === 415
        ? "Unsupported media type"
        : "Request body could not be read";
  return {
    status: err.statusCode,
    body: { error: { code: "INVALID_INPUT", message, request_id: requestId } },
  };
}

function fromZod(err: ZodError, requestId: string): { status: number; body: ErrorPayload } {
  return {
    status: 400,
    body: {
      error: {
        code: "INVALID_INPUT",
        message: "Request validation failed",
        details: {
          issues: err.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
            code: i.code,
          })),
        },
        request_id: requestId,
      },
    },
  };
}

function fromAppError(err: AppError, requestId: string): { status: number; body: ErrorPayload } {
  return {
    status: err.httpStatus,
    body: {
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
        request_id: requestId,
      },
    },
  };
}

function fromUnknown(err: unknown, requestId: string): { status: number; body: ErrorPayload } {
  return {
    status: 500,
    body: {
      error: {
        code: "INTERNAL",
        message: "Internal server error",
        request_id: requestId,
      },
    },
  };
}

/**
 * The seconds a `RATE_LIMITED` or an `UPSTREAM_UNAVAILABLE` error asks the
 * caller to wait, as the `Retry-After` header carries them: whole, rounded
 * up, at least 1. Null for any other error, and for one that does not say.
 */
function retryAfterOf(err: unknown): number | null {
  if (!isAppError(err)) return null;
  if (err.code !== "RATE_LIMITED" && err.code !== "UPSTREAM_UNAVAILABLE") return null;
  const seconds = err.details?.["retry_after_seconds"];
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return null;
  return Math.max(1, Math.ceil(seconds));
}

export async function errorHandler(
  err: unknown,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const requestId = request.id;

  let mapped: { status: number; body: ErrorPayload };
  if (isAppError(err)) {
    mapped = fromAppError(err, requestId);
  } else if (isZodError(err)) {
    mapped = fromZod(err, requestId);
  } else if (isFastifyValidationError(err)) {
    mapped = {
      status: 400,
      body: {
        error: {
          code: "INVALID_INPUT",
          message: err.message,
          details: err.validation ? { issues: err.validation } : undefined,
          request_id: requestId,
        },
      },
    };
  } else if (isRefusedRequest(err)) {
    mapped = fromRefusedRequest(err, requestId);
  } else {
    mapped = fromUnknown(err, requestId);
  }

  // Log: 5xx ou forceLogError em nível error; 4xx em warn.
  const isError = mapped.status >= 500 || (isAppError(err) && err.forceLogError);
  const logFn = isError ? request.log.error.bind(request.log) : request.log.warn.bind(request.log);
  // A refused request is logged by its kind only: the framework's error text
  // may quote the body. Any other error is logged by its class, its codes,
  // the database's names and the frames of its stack (`errorForLog`), never
  // by its message: a failed query's is the statement with every parameter,
  // a person's name and e-mail among them. An AppError's own message is the
  // line's text below.
  const cause = isRefusedRequest(err)
    ? { refused: (err as { code?: string }).code ?? err.name }
    : { err: errorForLog(err) };
  logFn(
    {
      ...cause,
      code: mapped.body.error.code,
      status: mapped.status,
    },
    `request failed: ${mapped.body.error.message}`,
  );

  const retryAfter = retryAfterOf(err);
  if (retryAfter !== null && !reply.hasHeader("retry-after")) {
    void reply.header("retry-after", String(retryAfter));
  }

  await reply.status(mapped.status).send(mapped.body);
}
