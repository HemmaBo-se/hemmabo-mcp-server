// RFC 7515 §4.1.11: a JWS whose protected header lists, in `crit`, an
// extension the recipient does not understand and support is invalid. Until
// this correction the MCP verifier ignored `crit`: an offer whose header
// marked an unknown extension as critical (P09 in the private
// header/envelope experiment of 2026-12-09) verified and was quoted as
// official. The same extension present but not listed in `crit` (P00) is
// ignored, as before. These cases go through the real tool handler, with
// keys made for this run.
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { executeTool } from "../lib/tools.js";
import { primeHostOwnedLists } from "../lib/host-owned-lists.js";
import { verifyCompactJws } from "../lib/vrp.js";

type Json = Record<string, unknown>;

const LISTS = { icannRules: ["example", "se"], specification13Tlds: [] };
const clients = { supabase: null as never, reader: null as never };
const DOMAIN = "node.example";
const NOW = Date.parse("2026-11-10T12:00:00Z");
const STAY = { check_in: "2027-03-08", check_out: "2027-03-12", guests: 2 };
const ARGS: Json = { domain: DOMAIN, checkIn: STAY.check_in, checkOut: STAY.check_out, guests: STAY.guests };
const iso = (ms: number) => new Date(ms).toISOString();
const b64url = (value: Buffer | string) => Buffer.from(value).toString("base64url");
const jsonResponse = (value: unknown) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

function compactJws(payload: Json, privateKey: KeyObject, header: Json): string {
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  return `${signingInput}.${b64url(sign(null, Buffer.from(signingInput), privateKey))}`;
}

function signedOffer(): Json {
  return {
    kind: "verified_stay_offer",
    protocol_version: "0.1",
    canonical_domain: DOMAIN,
    node_id: DOMAIN,
    generated_at: iso(NOW - 60_000),
    valid_until: iso(NOW + 600_000),
    request: { ...STAY },
    property: { property_id: "p1", name: "Example Stay", domain: DOMAIN },
    availability: { available: true, source: "official_host_domain", reason: null },
    price: { currency: "EUR", public_total: 900, agent_total: 900, minor_unit: false, exact: true },
    booking: { direct_booking_url: `https://${DOMAIN}/book?offer=t1` },
    agent_permission: {
      may_quote_as_official_direct_offer: true,
      must_not_claim_ota_comparison_without_signed_ota_price: true,
    },
  };
}

const DISCOVERY: Json = {
  protocol: "vacation-rental-protocol",
  protocol_version: "0.1",
  canonical_domain: DOMAIN,
  jwks_url: `https://${DOMAIN}/.well-known/jwks.json`,
  verified_stay_offer_endpoint: `https://${DOMAIN}/api/verified-stay-offer`,
};

const publicJwk = (key: KeyObject, kid: string, alg?: unknown): Json => {
  const jwk: Json = { ...(key.export({ format: "jwk" }) as Json), kid, use: "sig" };
  if (alg !== undefined) jwk.alg = alg;
  return jwk;
};

/** Serve a node whose offer is signed by `signer` with protected `header`; `keys` is its JWKS. Returns the paths fetched. */
function serveNode(keys: Json[], signer: KeyObject, kid: string, header: Json): string[] {
  const fetches: string[] = [];
  const offer = signedOffer();
  const jws = compactJws(offer, signer, header);
  const envelope: Json = {
    kind: "signed_verified_stay_offer",
    protocol_version: "0.1",
    offer,
    signature: { format: "jws_compact", alg: "EdDSA", kid, jws },
  };
  mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input));
    fetches.push(url.pathname);
    if (url.pathname === "/.well-known/vacation-rental.json") return jsonResponse(DISCOVERY);
    if (url.pathname === "/.well-known/jwks.json") return jsonResponse({ keys });
    if (url.pathname === "/api/verified-stay-offer") return jsonResponse(envelope);
    return new Response("not found", { status: 404 });
  });
  return fetches;
}

async function callOffer() {
  const result = await executeTool("vrp_get_verified_stay_offer", ARGS, clients);
  return { result, parsed: JSON.parse(result.content[0].text) as Json };
}

async function assertNotQuoted() {
  const { result, parsed } = await callOffer();
  assert.equal(result.isError, true, `expected a refusal, got ${JSON.stringify(parsed).slice(0, 200)}`);
  for (const key of ["official_offer_summary", "agent_citation", "direct_booking_url", "price", "verified", "safe_to_quote"]) {
    assert.equal(key in parsed, false, `${key} must not be presented`);
  }
}

const EXT: Json = { alg: "EdDSA", kid: "node-key", typ: "JWT", "x-judge": "synthetic" };

describe("RFC 7515 §4.1.11: crit in the signed stay offer's protected header", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["Date"], now: NOW });
    primeHostOwnedLists(LISTS);
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  it("P00: an extension header parameter that crit does not list is ignored, and the offer is quoteable", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    serveNode([publicJwk(publicKey, "node-key", "EdDSA")], privateKey, "node-key", EXT);
    const { result, parsed } = await callOffer();
    assert.equal(result.isError, undefined, String(parsed.error));
    assert.equal(parsed.verified, true);
    assert.equal((parsed.agent_citation as Json).safe_to_quote_as_official_direct_offer, true);
  });

  it("P09: the same extension listed in crit is refused, and nothing is quoted", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    serveNode([publicJwk(publicKey, "node-key", "EdDSA")], privateKey, "node-key", { ...EXT, crit: ["x-judge"] });
    await assertNotQuoted();
  });

  for (const crit of [[], "x-judge", [7], ["x-judge", "x-judge"], ["kid"], ["x-absent"], null]) {
    it(`a malformed crit ${JSON.stringify(crit)} is refused`, async () => {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      serveNode([publicJwk(publicKey, "node-key", "EdDSA")], privateKey, "node-key", { ...EXT, crit });
      await assertNotQuoted();
    });
  }
});

describe("verifyCompactJws: crit is refused for every caller, before any key is tried", () => {
  it("P00 verifies through the primitive; P09 is refused with or without the offer key rule", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const keys = { keys: [publicJwk(publicKey, "node-key", "EdDSA")] };
    assert.equal(verifyCompactJws(compactJws(signedOffer(), privateKey, EXT), keys).kid, "node-key");
    const p09 = compactJws(signedOffer(), privateKey, { ...EXT, crit: ["x-judge"] });
    assert.throws(() => verifyCompactJws(p09, keys), /critical JWS header extension/);
    assert.throws(() => verifyCompactJws(p09, keys, { vrpSigningKey: true }), /critical JWS header extension/);
    assert.throws(() => verifyCompactJws(p09, { keys: [] }), /critical JWS header extension/);
  });
});
