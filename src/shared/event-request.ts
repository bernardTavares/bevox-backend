/**
 * What an error tracker's event may say of the request it describes: what
 * helps to find the error, and never a credential, a cookie, a query, a body
 * or where the request came from.
 *
 * No import from the application: the tracker's bootstrap loads this file
 * before anything else.
 */

/** An error tracker's event, as much of it as may describe the request. */
export interface EventRequestLike {
  request?: {
    data?: unknown;
    cookies?: unknown;
    headers?: Record<string, string>;
    query_string?: unknown;
    url?: string;
  };
  contexts?: { trace?: { data?: Record<string, unknown> } };
  spans?: Array<{ data?: Record<string, unknown> }>;
  breadcrumbs?: Array<{ data?: Record<string, unknown> }>;
}

/**
 * The headers of a request an event may say. A list of what stays, not of what
 * goes: the credentials of this backend travel in headers of several names (a
 * login or staff token, a partner's key, a webhook's signature, a cookie), and
 * a new one must not have to be remembered here.
 */
const HEADERS_KEPT: ReadonlySet<string> = new Set([
  "accept",
  "content-length",
  "content-type",
  "x-request-id",
]);

/** A trace's fields that say who asked, or repeat the query or the body. */
const FIELDS_REMOVED: ReadonlySet<string> = new Set([
  "client.address",
  "http.client_ip",
  "http.query",
  "http.request.body.data",
  "http.user_agent",
  "url.query",
  "user_agent.original",
]);

/** A trace's fields that hold an address, which may carry a query. */
const FIELDS_WITH_ADDRESS: ReadonlySet<string> = new Set([
  "http.target",
  "http.url",
  "url",
  "url.full",
  "url.path",
]);

const HEADER_FIELD = /^http\.(?:request|response)\.header\.([^.]+)/;

/** An address without its query and fragment: an invitation's ticket travels in one. */
function withoutQuery(address: string): string {
  return address.replace(/[?#].*$/s, "");
}

function scrubFields(fields: Record<string, unknown> | undefined): void {
  if (typeof fields !== "object" || fields === null) return;
  for (const [name, value] of Object.entries(fields)) {
    const header = HEADER_FIELD.exec(name)?.[1]?.replaceAll("_", "-").toLowerCase();
    if (FIELDS_REMOVED.has(name) || (header !== undefined && !HEADERS_KEPT.has(header))) {
      delete fields[name];
    } else if (FIELDS_WITH_ADDRESS.has(name) && typeof value === "string") {
      fields[name] = withoutQuery(value);
    }
  }
}

/**
 * Leaves of the request, in an event on its way to the error tracker, only
 * what helps to find an error: the method, the address without its query and
 * the headers in `HEADERS_KEPT`. The tracker's library adds every header to
 * every event, whatever it was told to collect, and the body, the cookies, the
 * query and where the request came from may be a credential or a person's
 * data. The same holds for the fields of a trace, of its parts and of the
 * steps before an error.
 */
export function scrubEventRequest<T extends EventRequestLike>(event: T): T {
  const request = event.request;
  if (typeof request === "object" && request !== null) {
    delete request.data;
    delete request.cookies;
    delete request.query_string;
    if (typeof request.url === "string") request.url = withoutQuery(request.url);
    if (typeof request.headers === "object" && request.headers !== null) {
      request.headers = Object.fromEntries(
        Object.entries(request.headers).filter(([name]) => HEADERS_KEPT.has(name.toLowerCase())),
      );
    }
  }
  scrubFields(event.contexts?.trace?.data);
  for (const span of event.spans ?? []) scrubFields(span.data);
  for (const step of event.breadcrumbs ?? []) scrubFields(step.data);
  return event;
}
