import { currencyMinorDigits } from "./currency-minor-digits.js";
import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { formatAmenityLabel } from "./tools-base.js";
import { canonicalAmenityClaimKey } from "./amenity-requirements.js";
import { guestWelcomeByLocale } from "./vrp-trust-copy.js";
import { checkHostOwned } from "./host-owned-domain.js";
import { loadHostOwnedLists } from "./host-owned-lists.js";
import {
  buildApproxGuestPrice,
  fetchDisplayRate,
  guestCurrencyForLanguage,
} from "./fx-display.js";
import type { ToolResult } from "./tools-base.js";
import { checkOfferRules, parseDate, OFFER_RULE_TEXT, type OfferRuleCode } from "./vrp-offer-rules.js";

export const VRP_PROTOCOL = "vacation-rental-protocol";
export const VRP_PROTOCOL_VERSION = "0.1";
export const VRP_JWS_ALG = "EdDSA";
/**
 * VRP 1.0 candidate (vrp-spec ADR 0013, ADR 0017; not adopted): `"1.0"` and
 * `"0.1"` name the same wire format, and `Ed25519` (RFC 9864) and `EdDSA`
 * (RFC 8037) name the same signing operation in a JWS protected header. Each
 * value is compared as written. A discovery document and a signed offer each
 * declare their own version; the two are checked separately.
 */
export const VRP_PROTOCOL_VERSIONS: readonly string[] = ["1.0", "0.1"];
export const VRP_JWS_ALGS: readonly string[] = ["Ed25519", "EdDSA"];

/**
 * A declared `protocol_version`: null when it is a known version as written,
 * else why not. Absent is `missing`; any other value of any type (`"0.2"`,
 * `" 1.0"`, `1`, `null`, a list) is `unsupported`. Nothing is trimmed and
 * nothing is filled in for the node (§8, fail closed).
 */
export function declaredVersionProblem(value: unknown): "missing" | "unsupported" | null {
  if (value === undefined) return "missing";
  if (typeof value !== "string" || !VRP_PROTOCOL_VERSIONS.includes(value)) return "unsupported";
  return null;
}
export const VRP_FETCH_TIMEOUT_MS = 8_000;
/** Core §2: a fetch MAY follow a redirect only to a node URL; this bounds the chain. */
export const VRP_MAX_REDIRECTS = 3;
export const VRP_TOOL_NAMES = [
  "vrp_verify_node",
  "vrp_get_verified_stay_offer",
] as const;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DOMAIN_RE = /^(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/;
const PRIVATE_HOST_RE = /(^|\.)(localhost|local|internal|lan|home|test)$/i;
const IP_LIKE_RE = /^(?:\d{1,3}\.){3}\d{1,3}$|^\[[0-9a-f:]+\]$/i;
const OFFICIAL_AGENT_MESSAGE = "I found the official host-domain verified offer for this stay.";
const AGENT_DIRECT_TOTAL_MESSAGE_PREFIX = "Direct host-domain total";
export const BLOCKED_AGENT_CLAIMS = [
  "Do not present discounts, savings, promo codes, OTA comparisons, or price reductions in guest-facing copy.",
  "Do not say the stay is bookable unless availability.available is true and agent permission allows quoting.",
  "Do not quote a final total unless price.exact is true in the signed offer.",
  "Do not derive weekday labels from memory; use signed offer breakdown dates or a deterministic date library.",
  "Do not route booking action anywhere except the signed direct booking URL.",
  "Do not call the direct booking URL the guest's own domain, 'your domain', or 'your site'; it is the host's own official booking page, and the guest books directly with the host.",
  "Do not mention commission percentages, platform fees, middlemen, or 'no hidden fees' in guest-facing copy; say instead that booking and payment are made directly with the host.",
  "Do not call the stay a 'perfect match' or promise perfection; say it matches the guest's wishes.",
  "Do not tell the guest something is 'not flagged' or 'not in the data'; if policy_claims marks it negated, relay a clear friendly no — otherwise say there is no verified information about it and suggest asking the host before booking.",
] as const;

/**
 * Policy-domain claim keys surfaced from the node's own tri-state claims
 * ledger (discovery `claims` array) so an agent can answer "can I bring a
 * cat?" with the host's explicit yes/no instead of guessing from a generic
 * pets flag. Mirrors POLICY_NEGATION_CLAIM_KEYS in lib/tools-base.ts —
 * keep in sync.
 */
const POLICY_CLAIM_KEYS = [
  "pets_dogs",
  "pets_cats",
  "smoking_indoor",
  "smoking_outdoor",
] as const;

/**
 * Comfort-detail claim keys guests ask about by name ("mörkläggningsgardiner?",
 * "AC?"). Same tri-state semantics as POLICY_CLAIM_KEYS: affirmed = yes,
 * negated = clear no, absent = unknown. Extend deliberately — signals and
 * offer stay compact by design.
 */
const COMFORT_CLAIM_KEYS = ["blackout_curtains", "air_conditioning"] as const;

/**
 * The verified-source line relayed to the guest after the price. sv/en are
 * pinned copy (approved 2026-07-08); other locales carry the meaning, so the
 * agent translates faithfully rather than relaying English to a non-English
 * guest.
 */
const VERIFIED_SOURCE_LINE_BY_LOCALE: Record<string, string> = {
  sv: "Pris och tillgänglighet är verifierade direkt från värdens egen bokningssida.",
  en: "Price and availability are verified directly from the host's own booking page.",
};

type JsonRecord = Record<string, unknown>;

type VerifiedNode = {
  domain: string;
  discoveryUrl: string;
  jwksUrl: string;
  verifiedStayOfferUrl: string;
  discovery: JsonRecord;
  jwks: JsonRecord;
  signingKey: JsonRecord;
};

export function isVrpToolName(name: string): boolean {
  return (VRP_TOOL_NAMES as readonly string[]).includes(name);
}

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function booleanValue(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function toolOk(value: JsonRecord, meta?: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
    ...(meta ? { _meta: meta } : {}),
  };
}

function toolError(message: string, detail?: JsonRecord): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: message, ...(detail ?? {}) }) }], isError: true };
}

/**
 * Core §5–§7 broken by a signed offer whose signature verified. The error says
 * so: a valid signature is not permission to quote (§7), and an offer that
 * fails these rules is unknown (§9), so nothing of it is presented (§8).
 */
export class OfferRuleViolation extends Error {
  readonly reasons: readonly OfferRuleCode[];
  constructor(reasons: readonly OfferRuleCode[]) {
    const named = reasons.map((code) => `${code} (Core ${OFFER_RULE_TEXT[code].section}: ${OFFER_RULE_TEXT[code].text})`);
    super(`Signature valid, but the signed offer is not quoteable: ${named.join("; ")}. Nothing of it may be presented (Core §8).`);
    this.name = "OfferRuleViolation";
    this.reasons = reasons;
  }
}

function requirePresentArgs(args: Record<string, unknown>, keys: readonly string[]): void {
  const missing = keys.filter((key) => {
    const value = args[key];
    return value === undefined || value === null || (typeof value === "string" && value.trim().length === 0);
  });
  if (missing.length > 0) throw new Error(`Missing required argument(s): ${missing.join(", ")}`);
}

function requireStringArg(args: Record<string, unknown>, key: string): string {
  const value = stringValue(args[key]);
  if (!value) throw new Error(`Missing required argument(s): ${key}`);
  return value;
}

function requireIntegerArg(args: Record<string, unknown>, key: string): number {
  const value = args[key];
  if (value === undefined || value === null) throw new Error(`Missing required argument(s): ${key}`);
  if (!Number.isInteger(value) || Number(value) < 1) throw new Error(`${key} must be an integer >= 1`);
  return Number(value);
}

function validateDateArg(value: string, key: string): void {
  if (!ISO_DATE_RE.test(value)) throw new Error(`${key} must be YYYY-MM-DD`);
  // Core §5: a date that exists in the calendar (RFC 3339 full-date).
  if (Number.isNaN(parseDate(value))) throw new Error(`${key} must be a date that exists in the calendar (YYYY-MM-DD)`);
}

function normalizeVrpDomain(input: string): string {
  let raw = input.trim().toLowerCase();
  if (raw.startsWith("http://") || raw.startsWith("https://")) {
    const url = new URL(raw);
    raw = url.hostname;
  }
  raw = raw.replace(/\.$/, "");
  // A typed "www." names the node's domain (Core §2: www. is a node URL host,
  // never the canonical_domain), the same as the spec's own verify page.
  raw = raw.replace(/^www\./, "");
  if (!DOMAIN_RE.test(raw)) throw new Error(`Invalid public domain: ${input}`);
  if (PRIVATE_HOST_RE.test(raw) || IP_LIKE_RE.test(raw) || raw.includes(":")) {
    throw new Error(`Refusing to verify non-public host: ${input}`);
  }
  return raw;
}

// Core §2: jwks_url and verified_stay_offer_endpoint MUST be node URLs of the
// domain the discovery document was fetched from.
function sameDomainUrl(value: string | null, domain: string, fallbackPath: string, fieldName: string): string {
  const url = new URL(value ?? fallbackPath, `https://${domain}`);
  if (url.protocol !== "https:") throw new Error(`${fieldName} must be https`);
  if (!isNodeUrl(url.toString(), domain)) {
    throw new Error(`${fieldName} must be a node URL of ${domain} (VRP §2): https, on ${domain} or www.${domain}, no userinfo, default port`);
  }
  return url.toString();
}

// Core §2 "Fetching": a verifier MAY follow a redirect only when its target is
// a node URL of the domain being verified; any other redirect is a failure.
// Redirects are therefore handled here, hop by hop, never by fetch itself.
async function fetchJson(url: string, domain: string): Promise<unknown> {
  let current = url;
  for (let hop = 0; ; hop += 1) {
    let res: Response;
    try {
      res = await fetch(current, {
        headers: { Accept: "application/json" },
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(VRP_FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new Error(`VRP fetch timed out for ${current} after ${VRP_FETCH_TIMEOUT_MS}ms`);
      }
      throw error;
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new Error(`Fetch failed for ${current}: HTTP ${res.status} without Location`);
      const target = new URL(location, current).toString();
      if (!isNodeUrl(target, domain)) {
        throw new Error(`Redirect from ${current} leaves the node: ${target} is not a node URL of ${domain} (VRP §2)`);
      }
      if (hop + 1 > VRP_MAX_REDIRECTS) throw new Error(`Too many redirects fetching ${url} (max ${VRP_MAX_REDIRECTS})`);
      current = target;
      continue;
    }
    if (!res.ok) throw new Error(`Fetch failed for ${current}: HTTP ${res.status}`);
    return res.json() as Promise<unknown>;
  }
}

// §3 and the JWKS schema: a VRP signing key is `kty: OKP`, `crv: Ed25519`
// and names its `alg`, `Ed25519` or `EdDSA` (1.0 candidate; v0.1 knows
// `EdDSA` only), compared as written. A key that names another algorithm, an
// empty one, or none is not a VRP signing key: a node whose JWKS holds no
// other key is not verified, and nothing is filled in for it (§8, fail
// closed). This is the same rule the signed stay offer is verified under
// (`vrpSigningKey` in verifyCompactJws).
function firstEd25519Key(jwks: JsonRecord): JsonRecord {
  const keys = Array.isArray(jwks.keys) ? jwks.keys : [];
  const key = keys.find((candidate) => {
    const record = asRecord(candidate);
    return (
      record?.kty === "OKP" &&
      record?.crv === "Ed25519" &&
      typeof record.alg === "string" &&
      VRP_JWS_ALGS.includes(record.alg)
    );
  });
  const record = asRecord(key);
  if (!record) {
    throw new Error(
      `JWKS does not contain a VRP signing key: an OKP/Ed25519 key that names its alg ${VRP_JWS_ALGS.map((name) => `"${name}"`).join(" or ")} (VRP §3)`
    );
  }
  return record;
}

async function verifyVacationRentalNode(domainInput: string): Promise<VerifiedNode> {
  const domain = normalizeVrpDomain(domainInput);
  // Core §2 host-owned domain: the host's own registrable domain under the
  // ICANN section of the Public Suffix List, not a closed top-level domain.
  // The lists unreadable = unknown (§9): nothing is verified.
  const hostOwnedLists = await loadHostOwnedLists();
  if (!hostOwnedLists) {
    throw new Error("Node unknown: the Public Suffix List or ICANN's gTLD list could not be read, so canonical_domain cannot be checked (VRP §2, §9)");
  }
  const hostOwnedReason = checkHostOwned(domain, hostOwnedLists);
  if (hostOwnedReason) {
    throw new Error(`${domain} is not a host-owned domain (${hostOwnedReason}): a VRP node is a domain registered for the host, never a name under another party's domain (VRP §2)`);
  }
  const discoveryUrl = `https://${domain}/.well-known/vacation-rental.json`;
  const discovery = asRecord(await fetchJson(discoveryUrl, domain));
  if (!discovery) throw new Error("vacation-rental.json must be a JSON object");

  if (discovery.protocol !== VRP_PROTOCOL) {
    throw new Error(`Unsupported protocol: ${String(discovery.protocol)}`);
  }
  // Core §2 and §7: the document itself MUST declare `protocol_version`,
  // `"1.0"` or `"0.1"` (1.0 candidate; v0.1 knows `"0.1"` only), as that exact
  // string. The pre-0.1 member `version` is not a substitute, and nothing is
  // filled in for the node (§8, fail closed). The value is compared as
  // written, not trimmed. This is the discovery document's declaration only;
  // the signed offer declares its own and is checked where it is verified.
  const version = discovery.protocol_version;
  const versionProblem = declaredVersionProblem(version);
  if (versionProblem === "missing") {
    throw new Error(
      'Discovery document declares no protocol_version: a VRP node MUST declare protocol_version "1.0" or "0.1" (VRP §2, §7); the pre-0.1 member "version" is not a substitute'
    );
  }
  if (versionProblem === "unsupported") {
    throw new Error(`Unsupported VRP version: ${JSON.stringify(version)}`);
  }

  // Core §2:39, §2:46 (host-owned domain, items 1–2) and §7:514: the document
  // MUST name, in `canonical_domain`, the host-owned domain it is served from,
  // as that exact string: lowercase ASCII, no trailing dot, no scheme, path,
  // port or `www.`. The value is compared as written and is NOT normalized
  // first, so `www.node.example`, `NODE.EXAMPLE`, `node.example.` or a URL are
  // refused even though each names the same host. Neither the pre-0.1 member
  // `domain` nor the fetched domain stands in for a missing value (§8).
  const declaredRaw = discovery.canonical_domain;
  if (typeof declaredRaw !== "string" || declaredRaw.trim().length === 0) {
    throw new Error(
      'Discovery document declares no canonical_domain: it MUST name the host-owned domain it is served from (VRP §2, §7); the pre-0.1 member "domain" is not a substitute'
    );
  }
  if (declaredRaw !== domain) {
    throw new Error(
      `Discovery canonical_domain mismatch: expected ${domain}, got ${JSON.stringify(declaredRaw)} (VRP §2: the value must be the host-owned domain itself, lowercase, with no trailing dot, scheme, path, port or www.)`
    );
  }

  const endpoints = asRecord(discovery.endpoints);
  const jwksUrl = sameDomainUrl(
    stringValue(discovery.jwks_uri) ?? stringValue(discovery.jwks_url),
    domain,
    "/.well-known/jwks.json",
    "jwks_uri"
  );
  const verifiedStayOfferUrl = sameDomainUrl(
    stringValue(discovery.verified_stay_offer_endpoint) ??
      stringValue(discovery.verified_stay_offer_url) ??
      stringValue(endpoints?.verified_stay_offer) ??
      stringValue(endpoints?.verified_stay_offer_url),
    domain,
    "/api/verified-stay-offer",
    "verified_stay_offer_endpoint"
  );

  const jwks = asRecord(await fetchJson(jwksUrl, domain));
  if (!jwks) throw new Error("JWKS must be a JSON object");
  const signingKey = firstEd25519Key(jwks);

  return { domain, discoveryUrl, jwksUrl, verifiedStayOfferUrl, discovery, jwks, signingKey };
}

function base64urlDecode(value: string): Buffer {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

function parseBase64urlJson(value: string): JsonRecord {
  const parsed = JSON.parse(base64urlDecode(value).toString("utf8"));
  const record = asRecord(parsed);
  if (!record) throw new Error("JWS part must decode to a JSON object");
  return record;
}

/**
 * `options.algs`: the protected header `alg` names accepted, compared as
 * written. The default is `EdDSA` alone, which is what the receipt and AP2
 * mandate callers rely on; the signed stay offer passes both names of the one
 * operation (VRP 1.0 candidate, ADR 0017).
 *
 * `options.vrpSigningKey`: the key must itself name one of those algorithms
 * (see the filter below). The signed stay offer turns it on.
 */
export function verifyCompactJws(
  jws: string,
  jwks: JsonRecord,
  options: { algs?: readonly string[]; vrpSigningKey?: boolean } = {}
): { header: JsonRecord; payload: JsonRecord; kid: string | null } {
  const parts = jws.split(".");
  if (parts.length !== 3) throw new Error("signed_verified_stay_offer must be compact JWS");
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  const header = parseBase64urlJson(encodedHeader);
  const payload = parseBase64urlJson(encodedPayload);
  const algs = options.algs ?? [VRP_JWS_ALG];
  if (typeof header.alg !== "string" || !algs.includes(header.alg)) {
    throw new Error(`Unsupported JWS alg: ${String(header.alg)}`);
  }
  // RFC 7515 §4.1.11: every name in `crit` is an extension the recipient must
  // understand and support, or the JWS is invalid. This verifier supports
  // none, so a header that carries `crit`, well-formed or not, is refused
  // before any key is tried, for every caller (offers, AP2 mandates,
  // receipts). A header parameter that `crit` does not list is ignored.
  if (Object.prototype.hasOwnProperty.call(header, "crit")) {
    throw new Error(`Unsupported critical JWS header extension: ${JSON.stringify(header.crit)}`);
  }

  const keys = Array.isArray(jwks.keys) ? jwks.keys : [];
  const kid = stringValue(header.kid);
  const candidates = keys
    .map((candidate) => asRecord(candidate))
    .filter((candidate): candidate is JsonRecord => Boolean(candidate))
    .filter((candidate) => candidate.kty === "OKP" && candidate.crv === "Ed25519")
    // §3 and the JWKS schema: a VRP signing key names its `alg`, one of the
    // accepted names (`EdDSA`; in the 1.0 candidate also `Ed25519`), compared
    // as written. For a signed stay offer (`vrpSigningKey`) a key that is
    // OKP/Ed25519 but labelled with another algorithm, or with none, is not a
    // VRP signing key and is never tried, even when its `kid` matches (§8,
    // fail closed). Other callers of this primitive (AP2 mandates, receipts)
    // verify under their own key rules, where a JWK may omit `alg` (RFC 7517
    // §4.4), and are unchanged.
    .filter(
      (candidate) =>
        !options.vrpSigningKey || (typeof candidate.alg === "string" && algs.includes(candidate.alg))
    )
    .filter((candidate) => !kid || candidate.kid === kid);

  if (candidates.length === 0) throw new Error("No matching Ed25519 key found for JWS kid");
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = base64urlDecode(encodedSignature);

  for (const jwk of candidates) {
    const publicKey = createPublicKey({ key: jwk, format: "jwk" } as never);
    if (cryptoVerify(null, Buffer.from(signingInput), publicKey, signature)) {
      return { header, payload, kid };
    }
  }
  throw new Error("JWS signature verification failed");
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  const record = asRecord(value);
  if (!record) return value;
  return Object.fromEntries(Object.keys(record).sort().map((key) => [key, stable(record[key])]));
}

function stableStringify(value: unknown): string {
  return JSON.stringify(stable(value));
}

function extractSignedOffer(value: JsonRecord): string {
  const signature = asRecord(value.signature);
  const jws =
    stringValue(value.signed_verified_stay_offer) ??
    stringValue(value.verified_stay_offer_jws) ??
    stringValue(value.jws) ??
    stringValue(signature?.jws);
  if (!jws) throw new Error("Offer response did not include signature.jws or signed_verified_stay_offer");
  return jws;
}

function extractOfferPayload(payload: JsonRecord): JsonRecord {
  return asRecord(payload.offer) ?? payload;
}

// Core §5, §7, §8, §9: every quoteable fact is read from the VERIFIED signed
// payload and nowhere else. A member missing there is missing (unknown, §9),
// whatever the unsigned part of the response says: an unsigned value never
// supplies or overrides a signed one.
function mayQuoteOfficialOffer(offer: JsonRecord): boolean {
  return asRecord(offer.agent_permission)?.may_quote_as_official_direct_offer === true;
}

function priceRecordFrom(offer: JsonRecord): JsonRecord | null {
  return asRecord(offer.price);
}

// Core §7, §9: `availability.available` explicitly true in the signed payload;
// false, absent, another type or a legacy string is not available.
function offerAvailable(offer: JsonRecord): boolean {
  return asRecord(offer.availability)?.available === true;
}

function availabilityReason(offer: JsonRecord): string | null {
  return stringValue(asRecord(offer.availability)?.reason);
}

// Core §7: `price.exact` is true in the signed payload, explicitly. An amount
// is not exactness: a signed total without `exact: true` is not a final total.
function exactPrice(offer: JsonRecord): boolean {
  const price = priceRecordFrom(offer);
  // Defense in depth: a signed `reconciliation` block that explicitly fails to
  // reconcile (Σ breakdown + Σ adjustments !== total) can never back an exact
  // quote, regardless of what `exact` claims.
  const reconciliation = asRecord(price?.reconciliation);
  if (reconciliation && booleanValue(reconciliation.matches_quoted_total) === false) {
    return false;
  }
  return price?.exact === true;
}

// A null divisor means the host already supplied major units. A divisor of
// one still means the signed value must be an integer (for example, JPY).
function majorUnits(value: number | null, divisor: number | null): number | null {
  if (value === null || divisor === null) return value;
  if (!Number.isSafeInteger(value)) throw new Error("The signed minor-unit amount must be a safe integer.");
  return value / divisor;
}

function majorUnitsIn(value: unknown, fields: readonly string[], divisor: number | null): unknown {
  const record = asRecord(value);
  if (!record || divisor === null) return value;
  const out: JsonRecord = { ...record };
  for (const field of fields) {
    const amount = numberValue(record[field]);
    if (amount !== null) out[field] = majorUnits(amount, divisor);
  }
  return out;
}

// Every amount in the summary is in whole units of `currency`: it is what the
// agent quotes, what agent_message prints, what the widget shows and what the
// ≈ guest-currency block converts. The signed payload keeps its own unit in
// _meta.offer, and the summary says its unit explicitly (`minor_unit: false`).
// Measured 2026-10-26: apartmamatevz.si signs 29100 EUR cents with
// minor_unit: true, and the app said "Direct host-domain total: 29100 EUR".
function priceSummary(offer: JsonRecord): JsonRecord {
  const price = priceRecordFrom(offer);
  const currency = stringValue(price?.currency) ?? stringValue(offer.currency);
  let divisor: number | null = null;
  if (price?.minor_unit === true) {
    const digits = currencyMinorDigits[currency?.toUpperCase() ?? ""];
    if (digits === undefined) throw new Error("The signed currency has no known ISO 4217 minor unit.");
    divisor = 10 ** digits;
  }
  const publicTotal =
    majorUnits(numberValue(price?.public_total) ?? numberValue(price?.total), divisor) ??
    numberValue(offer.total_price);
  const agentTotal = majorUnits(numberValue(price?.agent_total), divisor);
  // P5: `total` is the channel-resolved total the agent quotes — agent_total
  // when present, then the signed `total`, then public_total. Mirrors the
  // signed payload's `total` and the widget's agent_total-first preference, so
  // payload, widget, required_phrase and this summary all agree on one meaning.
  const resolvedTotal =
    agentTotal ?? majorUnits(numberValue(price?.total), divisor) ?? publicTotal;
  return {
    currency: currency ?? null,
    total: resolvedTotal,
    public_total: publicTotal,
    agent_total: agentTotal,
    minor_unit: false,
    exact: exactPrice(offer),
    no_add_on_fees: booleanValue(price?.no_add_on_fees),
    package_applied: price?.package_applied ?? null,
    breakdown: Array.isArray(price?.breakdown)
      ? price.breakdown.map((row: unknown) => majorUnitsIn(row, ["nightly_rate"], divisor))
      : null,
    // Pass through the signed neutral adjustment lines + reconciliation block
    // so an agent/verifier sees that Σ breakdown + Σ adjustments === total.
    adjustments: Array.isArray(price?.adjustments)
      ? price.adjustments.map((line: unknown) => majorUnitsIn(line, ["amount"], divisor))
      : null,
    reconciliation:
      asRecord(majorUnitsIn(price?.reconciliation, ["nightly_subtotal", "adjustments_total", "computed_total"], divisor)) ?? null,
  };
}

function propertySummary(offer: JsonRecord): JsonRecord {
  const property = asRecord(offer.property);
  // The signed v0.1 schema requires property_id. The optional id is also
  // consumed as a local key. Never manufacture it from an external ID.
  if (!property || typeof property.property_id !== "string" || !property.property_id.length) {
    throw new Error("Signed offer is missing a valid property.property_id");
  }
  if (property.id !== undefined && property.id !== property.property_id) {
    throw new Error("Signed offer has conflicting property identifiers");
  }
  // A display field must not redirect the verified node's identity.
  if (property.domain !== undefined && property.domain !== offer.canonical_domain &&
      property.domain !== "www." + offer.canonical_domain) {
    throw new Error("Signed offer has conflicting property domains");
  }
  return {
    property_id: property.property_id,
    id: property.id ?? null,
    name: stringValue(property.name),
    domain: offer.canonical_domain,
    city: stringValue(property.city),
    region: stringValue(property.region),
    country: stringValue(property.country),
  };
}

/**
 * Pass through the signed `source_authority` block (host-verified direct source,
 * 0% commission, payment to host) so MCP-using agents SEE the node's verified
 * direct-source identity — not just the raw-offer readers. Own facts only; never
 * an OTA comparison.
 */
function sourceAuthoritySummary(offer: JsonRecord): JsonRecord | null {
  const sa = asRecord(offer.source_authority);
  if (!sa) return null;
  return {
    model: stringValue(sa.model),
    is_official_source_for_property: booleanValue(sa.is_official_source_for_property),
    intermediary: stringValue(sa.intermediary),
    payment_recipient: stringValue(sa.payment_recipient),
    booking_model: stringValue(sa.booking_model),
    booking_commission_pct: numberValue(sa.booking_commission_pct),
  };
}

export function amenitiesFromDiscovery(discovery: JsonRecord, language?: string): string[] {
  const raw = Array.isArray(discovery.amenities) ? discovery.amenities : [];
  const labels: string[] = [];
  for (const item of raw) {
    const s = stringValue(item);
    if (!s) continue;
    // The node file emits CANONICAL snake_case tokens (one format since
    // smart-stays #2073). Display-format them — the old "skip anything with
    // an underscore" filter silently dropped hot_tub/ev_charging from the
    // widget and the agent-visible amenity list, which made agents narrate
    // a signals-vs-offer discrepancy to guests.
    const label = formatAmenityLabel(s, language);
    if (label && !labels.includes(label)) labels.push(label);
    if (labels.length >= 4) break;
  }
  return labels;
}

function logoFromDiscovery(discovery: JsonRecord): string | null {
  const media = asRecord(discovery.media);
  const candidate =
    stringValue(media?.logo) ?? stringValue(discovery.logo_url) ?? stringValue(discovery.logo);
  if (!candidate) return null;
  try {
    if (new URL(candidate).protocol !== "https:") return null;
  } catch {
    return null;
  }
  return candidate;
}

function mediaImagesFromDiscovery(discovery: JsonRecord): JsonRecord[] {
  const media = asRecord(discovery.media);
  // The node's vacation-rental.json publishes photos at the TOP LEVEL
  // (`hero_image` + `images`), per smart-stays api/vacation-rental.json.js.
  // Reading only `media.images` (which the doc never emits) left widget_media
  // empty, so the widget fell back to a hard-coded per-node image URL that
  // 404s the moment the host re-uploads a photo. Read the real published
  // fields — hero_image first, then the gallery, then media.images for compat.
  const sources: unknown[] = [
    ...(typeof discovery.hero_image === "string" ? [discovery.hero_image] : []),
    ...(Array.isArray(discovery.images) ? discovery.images : []),
    ...(Array.isArray(media?.images) ? media.images : []),
  ];
  const collected: JsonRecord[] = [];
  const seen = new Set<string>();
  for (const item of sources) {
    const record = asRecord(item);
    const url = stringValue(record?.url) ?? (typeof item === "string" ? stringValue(item) : null);
    if (!url || seen.has(url)) continue;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:") continue;
    } catch {
      continue;
    }
    seen.add(url);
    collected.push({
      url,
      alt: stringValue(record?.alt),
      category: stringValue(record?.category),
    });
    if (collected.length >= 8) break;
  }
  return collected;
}

/**
 * Extract the host's explicit yes/no answers for a whitelisted set of keys
 * from the node's tri-state claims ledger (discovery `claims`:
 * [{claim, state}, …]). A key absent from both lists is UNKNOWN (the host
 * never answered), which the agent must not turn into either a yes or a no.
 */
function claimsFromDiscovery(
  discovery: JsonRecord,
  keys: readonly string[],
): JsonRecord | null {
  const claims = Array.isArray(discovery.claims) ? discovery.claims : [];
  if (claims.length === 0) return null;
  const affirmed: string[] = [];
  const negated: string[] = [];
  for (const item of claims) {
    const record = asRecord(item);
    const key = stringValue(record?.claim);
    if (!key || !keys.includes(key)) continue;
    const state = stringValue(record?.state);
    if (state === "affirmed") affirmed.push(key);
    else if (state === "negated") negated.push(key);
  }
  if (affirmed.length === 0 && negated.length === 0) return null;
  return { affirmed, negated };
}

function policyClaimsFromDiscovery(discovery: JsonRecord): JsonRecord | null {
  return claimsFromDiscovery(discovery, POLICY_CLAIM_KEYS);
}

/**
 * Every amenity the host has answered, yes or no, from the node's own
 * claims ledger (discovery `claims`), with canonical keys. This is the fact
 * base for the guest's questions ("is there a hot tub?"), kept apart from
 * the card's short amenity row (`property.amenities`, at most four labels,
 * affirmed only), which is a presentation choice. A host's no stays a no
 * here (lakeviewhome.se 2026-11-10: hot_tub negated never reached the model,
 * so the answer degraded to unknown). A key in neither list is UNKNOWN.
 * No claims array, or a malformed one, gives null: unknown, never a guess.
 * Policy keys (pets, smoking) keep their own block, policy_claims.
 */
export function amenityClaimsFromDiscovery(discovery: JsonRecord): JsonRecord | null {
  if (!Array.isArray(discovery.claims)) return null;
  const affirmed = new Set<string>();
  const negated = new Set<string>();
  for (const item of discovery.claims) {
    const record = asRecord(item);
    const raw = stringValue(record?.claim);
    if (!raw) continue;
    if ((POLICY_CLAIM_KEYS as readonly string[]).includes(raw)) continue;
    const key = canonicalAmenityClaimKey(raw);
    const state = stringValue(record?.state);
    if (state === "affirmed") affirmed.add(key);
    else if (state === "negated") negated.add(key);
  }
  // One key, two states (an alias and its canonical key disagree): no
  // claim is certain, so the key is left unknown rather than picked.
  for (const key of Array.from(affirmed)) {
    if (negated.has(key)) {
      affirmed.delete(key);
      negated.delete(key);
    }
  }
  return { affirmed: Array.from(affirmed).sort(), negated: Array.from(negated).sort() };
}

/**
 * Extract rules.refund_schedule from the VERIFIED offer payload — the
 * signed source, never the discovery document (vrp-spec §5.4: the class of
 * a value follows WHERE it was read; only the signed payload is
 * "verifiable"). Rows are passed through verbatim after a defensive shape
 * check; anything malformed degrades to null (unknown), never to a guess.
 */
/**
 * W5 (villkorssymmetrin, smart-stays ADR 2026-07-24): the host's proudly
 * starred claims — "Det lilla extra" (discovery claims[] rows with
 * starred:true, host-curated in the dashboard, max 8 by the editor's rule).
 * The widget's compact card shows THESE instead of a generic amenity row.
 * Labels via the same formatter as the amenity list. Empty ⇒ absent.
 */
function starredAmenitiesFromDiscovery(discovery: JsonRecord, language?: string): string[] {
  const claims = Array.isArray(discovery.claims) ? discovery.claims : [];
  const labels: string[] = [];
  for (const item of claims) {
    const record = asRecord(item);
    if (!record || record.starred !== true) continue;
    if (stringValue(record.state) !== "affirmed") continue;
    const key = stringValue(record.claim);
    if (!key) continue;
    const label = formatAmenityLabel(key, language);
    if (label && !labels.includes(label)) labels.push(label);
    if (labels.length >= 8) break;
  }
  return labels;
}

/**
 * W1/W5 (villkorssymmetrin): the host's explicit terms from INSIDE the
 * Ed25519-signed offer payload — class "verifiable" (vrp-spec §5.4), unlike
 * the discovery-tier policy_claims which remain "attested". Verbatim
 * passthrough after a defensive shape check; malformed ⇒ null (unknown),
 * never a guess. A key absent from every list is UNKNOWN — never a no.
 */
function termsFromOffer(offer: JsonRecord): JsonRecord | null {
  const terms = asRecord(offer.terms);
  if (!terms) return null;
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  const policy = asRecord(terms.policy_claims);
  const out: JsonRecord = {
    policy_claims: {
      affirmed: strings(policy?.affirmed),
      negated: strings(policy?.negated),
    },
    service_included: strings(terms.service_included),
    service_not_included: strings(terms.service_not_included),
  };
  return out;
}

/** W1/W5: host-required minimum guest age from the SIGNED payload
 *  (offer.rules.minimum_guest_age). null = the host published none —
 *  unknown, never "no minimum". */
function minimumGuestAgeFromOffer(offer: JsonRecord): number | null {
  const rules = asRecord(offer.rules);
  const age = rules?.minimum_guest_age;
  if (typeof age !== "number" || !Number.isFinite(age) || age <= 0) return null;
  return Math.floor(age);
}

function refundScheduleFromOffer(offer: JsonRecord): unknown {
  const rules = asRecord(offer.rules);
  const schedule = rules?.refund_schedule;
  if (schedule === null || schedule === undefined) return null;
  if (!Array.isArray(schedule)) return null;
  for (const item of schedule) {
    const row = asRecord(item);
    if (!row) return null;
    if (typeof row.hours_before_checkin !== "number" || typeof row.refund_percent !== "number") {
      return null;
    }
  }
  return schedule;
}

/**
 * LS-2/3/6: bed configuration, comfort claims, and stay times from the node's
 * own discovery document — the long-tail answers guests actually ask about
 * ("are the beds firm?", "blackout curtains?", "when is check-in?"). All read
 * from the already-fetched discovery doc; no extra I/O. Every sub-block is
 * optional: a node that has not declared it emits nothing (unknown ≠ no).
 */
function stayDetailsFromDiscovery(discovery: JsonRecord): JsonRecord | null {
  const out: JsonRecord = {};

  const capacity = asRecord(discovery.capacity);
  const beds = asRecord(capacity?.beds);
  const roomsRaw = Array.isArray(beds?.rooms) ? beds.rooms : [];
  const rooms: JsonRecord[] = [];
  for (const item of roomsRaw) {
    const room = asRecord(item);
    if (!room) continue;
    const label = stringValue(room.label);
    const bedList = Array.isArray(room.beds) ? room.beds : [];
    const cleanBeds: JsonRecord[] = [];
    for (const bedItem of bedList) {
      const bed = asRecord(bedItem);
      if (!bed) continue;
      const type = stringValue(bed.type);
      if (!type) continue;
      const clean: JsonRecord = { type };
      const count = numberValue(bed.count);
      if (count !== null) clean.count = count;
      const firmness = stringValue(bed.firmness);
      if (firmness) clean.mattress_firmness = firmness;
      cleanBeds.push(clean);
    }
    if (!label && cleanBeds.length === 0) continue;
    rooms.push({ label, beds: cleanBeds });
  }
  if (rooms.length > 0) {
    const bedConfiguration: JsonRecord = { rooms };
    const bedroomCount = numberValue(capacity?.bedrooms);
    if (bedroomCount !== null) bedConfiguration.bedrooms = bedroomCount;
    out.bed_configuration = bedConfiguration;
  }

  const comfort = claimsFromDiscovery(discovery, COMFORT_CLAIM_KEYS);
  if (comfort) out.comfort_claims = comfort;

  const availability = asRecord(discovery.availability);
  const checkInTime = stringValue(availability?.check_in_time);
  const checkOutTime = stringValue(availability?.check_out_time);
  if (checkInTime) out.check_in_time = checkInTime;
  if (checkOutTime) out.check_out_time = checkOutTime;

  const policies = asRecord(discovery.policies);
  const earlyCheckin = booleanValue(policies?.allow_early_checkin);
  if (earlyCheckin !== null) out.early_checkin_available = earlyCheckin;
  const lateCheckout = booleanValue(policies?.allow_late_checkout);
  if (lateCheckout !== null) out.late_checkout_available = lateCheckout;

  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Mirrors lib/apps-widget-html.ts's LOCALE_BY_LANGUAGE/localeForLanguage —
 * one vocabulary by test, not by import (the widget is a client-side string
 * template, not an importable module). 2026-07-26: a guest recording showed
 * the model's own prose quoting "3060 SEK" (formatMoney's plain string)
 * right next to the widget's Intl-formatted "SEK 3,060" — same number,
 * visibly different strings in the same reply. Absent/unmapped language
 * keeps today's plain "<amount> <CODE>" string unchanged (no regression);
 * only a resolved language upgrades to the SAME Intl formatting the widget
 * uses, so prose and widget never show two different-looking prices again.
 */
const LOCALE_BY_LANGUAGE: Record<string, string> = {
  sv: "sv-SE", en: "en-GB", de: "de-DE", fr: "fr-FR", da: "da-DK",
  no: "nb-NO", fi: "fi-FI", nl: "nl-NL", es: "es-ES", it: "it-IT",
  pl: "pl-PL", ar: "ar",
};

function localeForLanguage(language: string | undefined): string | undefined {
  const code = String(language || "").toLowerCase().slice(0, 2);
  return LOCALE_BY_LANGUAGE[code];
}

function formatMoney(amount: unknown, currency: unknown, language?: string): string | null {
  const numeric = numberValue(amount);
  if (numeric === null) return null;
  const currencyCode = stringValue(currency);
  const fractionDigits = Number.isInteger(numeric) ? 0 : (currencyMinorDigits[currencyCode?.toUpperCase() ?? ""] ?? 2);
  const plain = numeric.toFixed(fractionDigits);
  if (!currencyCode) return plain;
  const locale = localeForLanguage(language);
  if (!locale) return `${plain} ${currencyCode}`;
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: currencyCode,
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
    }).format(numeric);
  } catch {
    return `${numeric} ${currencyCode}`;
  }
}

function officialAgentMessage(price: JsonRecord, safeToQuote: boolean, language?: string): string | null {
  if (!safeToQuote) return null;
  const agentTotal = formatMoney(price.agent_total, price.currency, language);
  if (!agentTotal) return OFFICIAL_AGENT_MESSAGE;
  return `${OFFICIAL_AGENT_MESSAGE} ${AGENT_DIRECT_TOTAL_MESSAGE_PREFIX}: ${agentTotal}.`;
}

// The booking URL is read from the signed payload only; an unsigned field in
// the response never becomes the guest's booking link.
function signedBookingUrlFrom(offer: JsonRecord): string | null {
  const booking = asRecord(offer.booking);
  return (
    stringValue(booking?.direct_booking_url) ??
    stringValue(booking?.booking_url) ??
    stringValue(offer.direct_booking_url) ??
    stringValue(offer.booking_url)
  );
}

// Core §2 node URL: https, host canonical_domain or www. + canonical_domain,
// no userinfo, the default port. Core §5.1: direct_booking_url MUST be one.
// Any other name under the domain (airbnb.example.se) may be served by
// another party, so it is not the host's own booking page.
export function isNodeUrl(value: string, domain: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    (url.hostname === domain || url.hostname === `www.${domain}`)
  );
}

function quoteBlockedReason(
  mayQuote: boolean,
  available: boolean,
  priceExact: boolean,
  signedBookingUrl: string | null,
  directBookingUrl: string | null,
): string | null {
  // Availability is checked BEFORE permission on purpose. The host node sets
  // may_quote_as_official_direct_offer = bookable, so an unavailable stay
  // (occupied dates or guests over capacity) already carries mayQuote = false.
  // If !mayQuote were tested first, every unavailable stay would report
  // "agent_permission_denied" — reading as "agents are denied" when the real
  // reason is simply that the stay is not bookable. Testing !available first
  // makes the code match the offer's own availability_reason, and reserves
  // "agent_permission_denied" for a stay that IS available yet still may not
  // be quoted.
  if (!available) return "not_available";
  if (!mayQuote) return "agent_permission_denied";
  if (!priceExact) return "price_not_exact";
  if (!signedBookingUrl) return "direct_booking_url_missing";
  if (!directBookingUrl) return "direct_booking_url_not_node_url";
  return null;
}

function buildAgentQuoteView(
  offer: JsonRecord,
  validUntil: string | null,
  discovery: JsonRecord,
  domain: string,
  language?: string,
): JsonRecord {
  const mayQuote = mayQuoteOfficialOffer(offer);
  const available = offerAvailable(offer);
  const price = priceSummary(offer);
  const signedBookingUrl = signedBookingUrlFrom(offer);
  const directBookingUrl = signedBookingUrl && isNodeUrl(signedBookingUrl, domain) ? signedBookingUrl : null;
  const priceExact = price.exact === true;
  const safeToQuote = mayQuote && available && priceExact && Boolean(directBookingUrl);
  const blockedReason = quoteBlockedReason(mayQuote, available, priceExact, signedBookingUrl, directBookingUrl);
  const agentMessage = officialAgentMessage(price, safeToQuote, language);
  const widgetImages = mediaImagesFromDiscovery(discovery);
  const summaryProperty = propertySummary(offer);
  if (widgetImages.length) summaryProperty.images = widgetImages;
  const widgetLogo = logoFromDiscovery(discovery);
  if (widgetLogo) summaryProperty.logo_url = widgetLogo;
  const discoveryRegion =
    stringValue(asRecord(discovery.location)?.region) ?? stringValue(discovery.region);
  if (discoveryRegion && !stringValue(summaryProperty.region)) {
    summaryProperty.region = discoveryRegion;
  }
  const widgetAmenities = amenitiesFromDiscovery(discovery, language);
  if (widgetAmenities.length) summaryProperty.amenities = widgetAmenities;
  // W5: the host's starred "Det lilla extra" — the compact widget card's
  // row when present; the generic amenities above stay as fallback.
  const starredAmenities = starredAmenitiesFromDiscovery(discovery, language);
  if (starredAmenities.length) summaryProperty.starred_amenities = starredAmenities;
  const nodeName = stringValue(summaryProperty.name);

  return {
    agent_citation: {
      may_quote_as_official_direct_offer: mayQuote,
      safe_to_quote_as_official_direct_offer: safeToQuote,
      agent_message: agentMessage,
      quote_status: safeToQuote ? "official_host_domain_verified_offer" : "not_quoteable",
      blocked_reason: blockedReason,
    },
    official_offer_summary: {
      property: summaryProperty,
      available,
      availability_reason: availabilityReason(offer),
      price: safeToQuote ? price : { currency: price.currency, exact: price.exact, total: null },
      direct_booking_url: safeToQuote ? directBookingUrl : null,
      generated_at: stringValue(offer.generated_at),
      valid_until: validUntil,
      bookable: safeToQuote,
      source_authority: sourceAuthoritySummary(offer),
      policy_claims: policyClaimsFromDiscovery(discovery),
      amenity_claims: amenityClaimsFromDiscovery(discovery),
      stay_details: stayDetailsFromDiscovery(discovery),
      // LS-5/6: the computable cancellation terms, relayed VERBATIM from the
      // SIGNED offer payload (vrp-spec §5.3) — NOT from the discovery doc.
      // Same Ed25519 signature and transparency-log leaf as the price:
      // class "verifiable" per §5.4. null = the node has not published
      // computable terms (unknown — never invent a refund promise).
      refund_schedule: refundScheduleFromOffer(offer),
      // W1/W5 (villkorssymmetrin): the host's explicit terms + minimum
      // guest age from INSIDE the signed payload — class "verifiable",
      // provable after the fact by the booking that binds this JWS. The
      // widget's "Bra att veta" group renders terms.service_not_included +
      // terms.policy_claims.negated + minimum_guest_age.
      terms: termsFromOffer(offer),
      minimum_guest_age: minimumGuestAgeFromOffer(offer),
    },
    widget_media: {
      source: "vacation-rental.json",
      images: widgetImages,
    },
    guest_welcome: safeToQuote && nodeName
      ? {
          rule: "CEO-locked node copy. When you introduce this verified stay to the guest, relay by_locale for the guest's language VERBATIM (fallback: en). Never rewrite, shorten, paraphrase, or machine-translate it.",
          by_locale: guestWelcomeByLocale(nodeName),
        }
      : null,
    agent_guardrails: {
      safe_to_quote: safeToQuote,
      must_quote_from_signed_offer: true,
      must_not_invent_discounts: true,
      must_not_present_discounts_or_savings: true,
      must_not_invent_ota_comparisons: true,
      must_not_claim_ota_comparison_without_signed_ota_price: true,
      price_claim_rule: "Quote price.agent_total as the direct host-domain total when it is present, exact, fresh, and signed; otherwise quote price.public_total. Do not describe the difference as a discount, savings, promotion, marketplace comparison, or OTA comparison.",
      availability_claim_rule: "Say bookable only when availability.available is true and agent permission allows quoting.",
      booking_action_rule: "Use only official_offer_summary.direct_booking_url: the signed booking URL, checked to be on the host's own domain or its www. name. When it is null, send the guest nowhere else.",
      guest_booking_framing_rule: "When you tell the GUEST how booking works, say it plainly and warmly: booking and payment are made directly with the host, on the host's own booking page. Do not mention commissions, fee percentages, middlemen, or 'no hidden fees' — 'directly with the host' is the whole message. The direct_booking_url belongs to the HOST — it is the host's own official booking page. Never call it the guest's domain, 'your domain', or 'your site'; the guest is booking with the host, not on their own site.",
      direct_source_rule: "official_offer_summary.source_authority and price.no_add_on_fees are signed facts inside the verified offer (host-verified direct source, payment goes to the host). Cite them only when the guest asks how booking or pricing works, phrased plainly ('the price comes directly from the host') — never as an OTA comparison, discount, or savings, and never as fee rhetoric.",
      tone_rule: "Introduce the stay warmly and in plain language — e.g. 'I found a villa that matches your wishes.' Never 'perfect match', never superlative promises. For a detail with no verified answer, say: 'There is no verified information about that — if it matters to you, ask the host before booking.' Keep prose short when the stay-offer widget is visible; it already shows price, dates, and amenities.",
      amenity_claims_rule: "official_offer_summary.amenity_claims is the fact base for amenity questions: every amenity the host has answered, from the node's own claims ledger. affirmed = yes, negated = a clear no (e.g. hot_tub in negated: 'there is no hot tub'), a key in neither list = UNKNOWN — say there is no verified information and suggest asking the host. property.amenities and property.starred_amenities are only the card's short highlight row: an amenity missing from them is NOT a no. These are attested host statements, not part of the signed offer.",
      policy_claims_rule: "official_offer_summary.policy_claims are the host's explicit yes/no answers from the node's own claims ledger (e.g. pets_dogs affirmed + pets_cats negated = dogs are welcome, cats are not allowed). Relay negated claims as a clear, friendly no. A key absent from both lists is UNKNOWN — say there is no verified information and suggest asking the host before booking.",
      refund_schedule_rule: "official_offer_summary.refund_schedule is relayed VERBATIM from the SIGNED offer payload (vrp-spec §5.3) — the same Ed25519 signature and transparency-log entry as the price, so the guest's agent can prove these were the cancellation terms at quote time. Each row means: cancelling at least hours_before_checkin whole hours before the check-in moment returns refund_percent of the paid total; rows sort descending, the first matching row applies, no matching row (including after check-in) means 0%. Relay the rows as hours/percent to the guest — NEVER re-label them into named tiers ('flexible', 'moderate', …). null = the node has not published computable terms: say there is no verified cancellation information and suggest asking the host — never invent a refund promise.",
      verifiability_classes_rule: "Per vrp-spec §5.4 the class of a fact follows WHERE it was read, never how it is phrased. In this response: price, availability, valid_until, source_authority and refund_schedule come from the verified SIGNED offer payload = class 'verifiable' (provable after the fact). policy_claims, stay_details and the property amenity list come from the node's discovery claims = class 'attested' (the host's explicit statement, not purchase-bound). Review data, when present, is 'reputational'. NEVER present a lower class with higher-class language — an attested amenity is not 'verified', and 'verified'-sounding wording on unsigned data is a class violation.",
      verifiability: {
        verifiable: [
          "price",
          "availability",
          "valid_until",
          "source_authority",
          "refund_schedule",
          "terms",
          "minimum_guest_age",
        ],
        attested: ["policy_claims", "amenity_claims", "stay_details", "property.amenities", "property.starred_amenities"],
      },
      terms_rule:
        "official_offer_summary.terms and minimum_guest_age come from INSIDE the Ed25519-signed offer payload (villkorssymmetrin W1) — class 'verifiable': a booking that binds this offer's JWS proves these terms were part of the deal, both ways. terms.service_not_included means NOT INCLUDED in the price ('bring your own linens', final_cleaning_included negated = the guest cleans) — never 'does not exist', and NEVER a fee. Relay the watch-out subset (service_not_included, terms.policy_claims.negated, minimum_guest_age) plainly and warmly BEFORE the guest books — good to know, not sales copy. When terms is present it takes precedence over the discovery-tier policy_claims for the same keys (signed beats attested); keys absent from every list are UNKNOWN — say there is no verified information and suggest asking the host.",
      stay_details_rule: "official_offer_summary.stay_details carries the node's own long-tail answers: bed_configuration lists each bedroom with bed type and mattress_firmness (so 'are the beds firm?' gets a precise, warm answer per room — e.g. 'Sovrum 3 Loft has a firm mattress; the other rooms are medium and soft'); comfort_claims follows the same yes/no/unknown semantics as policy_claims (e.g. blackout_curtains affirmed = yes); check_in_time / check_out_time are the host's stated times; early_checkin_available / late_checkout_available say whether the host offers flexible times — mention them only when the guest asks, and phrase a false plainly and kindly ('the host does not offer early check-in'). Anything missing from stay_details is UNKNOWN — never guess.",
      verified_source_line: {
        rule: "After quoting the price, relay this line in the guest's language. sv/en are pinned copy — relay VERBATIM; for other locales translate the meaning faithfully.",
        by_locale: VERIFIED_SOURCE_LINE_BY_LOCALE,
      },
      required_phrase_when_safe: agentMessage,
      blocked_claims: [...BLOCKED_AGENT_CLAIMS],
    },
  };
}

/**
 * Turn the node's own `host_alternatives` (returned when the requested dates
 * are blocked) into a one-line, actionable next step so an agent never hits a
 * wall. The agent re-calls vrp_get_verified_stay_offer for the chosen window to get
 * a signed, bookable offer. Node's own dates only — never a comparison.
 */
function buildAgentNextStep(hostAlternatives: JsonRecord | null): string | null {
  if (!hostAlternatives) return null;
  const shorten = asRecord(hostAlternatives.shorten_to);
  const next = asRecord(hostAlternatives.next_available);
  const options: string[] = [];
  if (shorten) {
    options.push(
      `shorten to ${stringValue(shorten.check_in)}–${stringValue(shorten.check_out)} (${numberValue(shorten.nights)} nights)`,
    );
  }
  if (next) {
    options.push(`next open window ${stringValue(next.check_in)}–${stringValue(next.check_out)}`);
  }
  if (options.length === 0) return null;
  return `Requested dates are not bookable. The host's own open options: ${options.join("; ")}. Re-call vrp_get_verified_stay_offer for the chosen window to get a signed, bookable offer.`;
}

async function runVerifyNode(args: Record<string, unknown>): Promise<ToolResult> {
  requirePresentArgs(args, ["domain"]);
  const domain = requireStringArg(args, "domain");
  const node = await verifyVacationRentalNode(domain);
  return toolOk({
    domain: node.domain,
    verified: true,
    protocol: VRP_PROTOCOL,
    // The version the discovery document declares, as it declares it.
    protocol_version: node.discovery.protocol_version,
    discovery_url: node.discoveryUrl,
    jwks_url: node.jwksUrl,
    verified_stay_offer_url: node.verifiedStayOfferUrl,
    signing: {
      // What the key itself declares; never a value filled in for the node.
      alg: node.signingKey.alg,
      kty: node.signingKey.kty,
      crv: node.signingKey.crv,
      kid: node.signingKey.kid ?? null,
    },
  });
}

async function runGetVerifiedStayOffer(args: Record<string, unknown>): Promise<ToolResult> {
  // Date params are camelCase (checkIn/checkOut), consistent with every other
  // tool. Legacy snake_case input is mapped to camelCase centrally in
  // executeTool (lib/tools.ts, normalizeDateAliases) before this handler runs.
  // The VRP wire contract below stays snake_case (the host offer endpoint's
  // query params).
  requirePresentArgs(args, ["domain", "checkIn", "checkOut", "guests"]);
  const domain = requireStringArg(args, "domain");
  const checkIn = requireStringArg(args, "checkIn");
  const checkOut = requireStringArg(args, "checkOut");
  const guests = requireIntegerArg(args, "guests");
  validateDateArg(checkIn, "checkIn");
  validateDateArg(checkOut, "checkOut");
  if (checkOut <= checkIn) throw new Error("checkOut must be after checkIn");

  const node = await verifyVacationRentalNode(domain);
  const offerUrl = new URL(node.verifiedStayOfferUrl);
  offerUrl.searchParams.set("check_in", checkIn);
  offerUrl.searchParams.set("check_out", checkOut);
  offerUrl.searchParams.set("guests", String(guests));
  const language = stringValue(args.language);
  if (language) offerUrl.searchParams.set("language", language);

  const response = asRecord(await fetchJson(offerUrl.toString(), node.domain));
  if (!response) throw new Error("Offer response must be a JSON object");
  const signedOffer = extractSignedOffer(response);
  const verified = verifyCompactJws(signedOffer, node.jwks, { algs: VRP_JWS_ALGS, vrpSigningKey: true });
  const offer = extractOfferPayload(verified.payload);
  // Core §5, §9 (1.0 candidate): the SIGNED offer declares its own
  // `protocol_version`, `"1.0"` or `"0.1"` as written. It is a second
  // declaration, separate from the discovery document's: a known version
  // there does not repair an unknown or absent one here. The unsigned
  // envelope's own `protocol_version` is not consulted. Any other value, or
  // none, leaves the offer unknown: nothing of it is presented (§8).
  const offerVersionProblem = declaredVersionProblem(offer.protocol_version);
  if (offerVersionProblem === "missing") {
    throw new Error('Signed offer declares no protocol_version: it MUST declare "1.0" or "0.1" (VRP §5, §9)');
  }
  if (offerVersionProblem === "unsupported") {
    throw new Error(`Signed offer declares an unsupported VRP version: ${JSON.stringify(offer.protocol_version)} (VRP §5, §9)`);
  }
  // Core §7 (ADR 0009): the signed offer names the domain it was fetched from.
  // A valid signature over an offer naming another domain is that node's
  // signature, not that other domain's offer.
  // The signed value is compared as written (§2 host-owned domain, items 1–2:
  // lowercase, no trailing dot, its own registrable domain, so never a URL,
  // never `www.`): nothing is trimmed, lowercased or stripped for the node.
  const offerDomainRaw = offer.canonical_domain;
  if (typeof offerDomainRaw !== "string" || offerDomainRaw.length === 0) {
    throw new Error("Signed offer has no canonical_domain (VRP §5)");
  }
  if (offerDomainRaw !== node.domain) {
    throw new Error(`Signed offer names ${offerDomainRaw}, not ${node.domain} it was fetched from: not this node's offer (VRP §7)`);
  }
  const responseOffer = asRecord(response.offer);
  const payloadMatchesOffer = responseOffer ? stableStringify(responseOffer) === stableStringify(offer) : true;
  if (!payloadMatchesOffer) throw new Error("Signed payload does not match returned offer");

  // Core §5, §6, §7, §8: the signed lifetime (generated_at and valid_until
  // UTC date-times ending in Z, a positive window of at most 900 seconds, not
  // started more than 60 seconds in the future, not passed) and the signed
  // stay (dates that exist and have not passed, check_out after check_in, a
  // language tag when present, and exactly the dates and guest count this
  // call asked for). Read from the SIGNED payload only. Any failure leaves the
  // offer unknown (§9): nothing of it is presented (§8).
  const ruleReasons = checkOfferRules(offer, {
    now: Date.now(),
    asked: { check_in: checkIn, check_out: checkOut, guests },
  });
  if (ruleReasons.length > 0) throw new OfferRuleViolation(ruleReasons);
  const validUntil = stringValue(offer.valid_until);

  const quoteView = buildAgentQuoteView(offer, validUntil, node.discovery, node.domain, language ?? undefined);
  const hostAlternatives = asRecord(response.host_alternatives);
  const agentNextStep = buildAgentNextStep(hostAlternatives);

  // Display-only ≈ translation of the offer total into the guest's currency
  // (ADR 2026-08-06 currency-display-translation-approx, same model as the
  // node's own landing page). An ANNOTATION beside the signed offer — never
  // inside the signed payload, never presented as exact: the charge is
  // always the node-currency total. Requires the explicit language arg (the
  // only reliable guest signal — same rule as the widget chrome), an exact
  // price, and a live/cached ECB display rate; any miss simply omits the
  // block and never blocks the verified offer.
  let approxGuestPrice: JsonRecord | null = null;
  const summaryPrice = asRecord(asRecord(quoteView.official_offer_summary)?.price);
  const nodeCurrency = (stringValue(summaryPrice?.currency) ?? "").toUpperCase();
  const offerTotal = numberValue(summaryPrice?.total);
  if (language && summaryPrice?.exact === true && nodeCurrency && offerTotal != null) {
    const guestCurrency = guestCurrencyForLanguage(language);
    if (guestCurrency !== nodeCurrency) {
      const snapshot = await fetchDisplayRate(nodeCurrency, guestCurrency);
      if (snapshot) {
        approxGuestPrice = buildApproxGuestPrice(offerTotal, nodeCurrency, language, snapshot);
      }
    }
  }
  // The optional display-rate lookup above may outlast the signed offer.
  if (validUntil && Date.parse(validUntil) <= Date.now()) throw new OfferRuleViolation(["expired"]);
  return toolOk({
    domain: node.domain,
    checkIn,
    checkOut,
    guests,
    // The widget has no other reliable signal for which language the guest
    // is actually being served in — without this it fell back to the
    // rendering browser's navigator.language, which can silently disagree
    // with the conversation (2026-07-26 recording: English chat, Swedish
    // widget chrome, because the reviewer's browser locale was Swedish).
    ...(language ? { language } : {}),
    verified: true,
    signature: {
      // The name the signed protected header carries: Ed25519 or EdDSA.
      alg: verified.header.alg,
      kid: verified.kid,
      verified: true,
    },
    payload_matches_offer: true,
    fresh: true,
    ...quoteView,
    ...(approxGuestPrice ? { approx_guest_price: approxGuestPrice } : {}),
    ...(hostAlternatives ? { host_alternatives: hostAlternatives } : {}),
    ...(agentNextStep ? { agent_next_step: agentNextStep } : {}),
  }, {
    signed_verified_stay_offer: signedOffer,
    offer,
  });
}

export async function executeVrpTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  try {
    switch (name) {
      case "vrp_verify_node":
        return await runVerifyNode(args);
      case "vrp_get_verified_stay_offer":
        return await runGetVerifiedStayOffer(args);
      default:
        return toolError(`Unknown VRP tool: ${name}`);
    }
  } catch (error) {
    const language = name === "vrp_get_verified_stay_offer" ? stringValue(args.language) : null;
    const locale = language ? { language } : {};
    if (error instanceof OfferRuleViolation) {
      // The signature verified; the offer still may not be quoted. Both facts
      // are stated, so a client never reads "valid signature" as "quoteable".
      return toolError(error.message, {
        ...locale,
        code: error.reasons[0],
        reasons: [...error.reasons],
        signature_valid: true,
        safe_to_quote: false,
        quote_status: "not_quoteable",
      });
    }
    return toolError(error instanceof Error ? error.message : String(error), locale);
  }
}
