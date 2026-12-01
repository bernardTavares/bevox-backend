/**
 * Channel provider vocabulary — the ONE place where the stored provider
 * value is translated to the meta-api channel value.
 *
 * Two vocabularies coexist on purpose:
 *   - Stored (inbound): "wa" | "ig". normalize.ts writes it into
 *     conversation_key ("channel:{provider}:{account}:{conversation}",
 *     UNIQUE), channel_connections.provider and customer_channels.provider.
 *     Persisted values are not migrated.
 *   - meta-api send body (POST /v1/messages, `channel`): "whatsapp" |
 *     "instagram".
 *
 * The long form is also accepted on input so rows written with it (test
 * seeds, manual inserts) keep resolving. Matching is exact: anything else
 * maps to null and the delivery seam skips (it never guesses a channel).
 */

export type MetaApiChannel = "whatsapp" | "instagram";

const STORED_TO_META_API: Readonly<Record<string, MetaApiChannel>> = {
  wa: "whatsapp",
  ig: "instagram",
  whatsapp: "whatsapp",
  instagram: "instagram",
};

export function toMetaApiChannel(provider: string | null | undefined): MetaApiChannel | null {
  if (!provider) return null;
  return Object.hasOwn(STORED_TO_META_API, provider) ? STORED_TO_META_API[provider]! : null;
}
