// VRP 1.0 candidate, the requirements it adds beside the two names
// (vrp-spec pull request 187, a draft and not adopted; ADR 0013 D10, D11, D12,
// D13), through the real tool handler.
//
// The cases are the candidate's own vectors, vendored byte for byte under
// spec/conformance-1.0-candidate/ at the vrp-spec commit SOURCE.json names:
//   - extensibility/vectors.v1.0.json: what a verifier does with a member it
//     does not recognise (§5.5), with other keys in the key set (§3), with the
//     reserved `additional_signatures` (§5.6), and where it fetches the keys
//     (§3, D13);
//   - offer-request/vectors.v1.0.json, `requests`: the request for an offer is
//     a GET with the stay in the query and no body (§4, D10).
// `nodes` in the offer-request file says what a node's answer to GET means for
// a node checker. This server asks; it does not judge a node by that answer, so
// those seven cases are not run here.
//
// Each case is served as a node and read by vrp_get_verified_stay_offer, so
// the result is what an agent would be given.
//
// NOT_YET lists the cases where this reader does not do what the candidate
// says. They run on every test run as `todo`, so the run shows them and stays
// green, and a case that starts to pass is reported as such. They are evidence
// outstanding (ADR 0013 D6), not a decision: whether and when this reader
// follows them waits for the decision on the candidate.

import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { executeTool } from "../lib/tools.js";
import { primeHostOwnedLists } from "../lib/host-owned-lists.js";

type Json = Record<string, unknown>;
type Expected = { accepted: boolean; reason: string | null; schema_valid: boolean; unrecognized: string[] };
type OfferCase = { name: string; note: string; input: Json; expected: Expected };
type KeySetCase = { name: string; note: string; jwks: Json; expected: Expected };
type DiscoveryCase = { name: string; note: string; document: Json; expected: { keys_from: string | null; reason: string | null } };
type RequestCase = {
  name: string;
  endpoint: string;
  stay: { check_in: string; check_out: string; guests: number };
  expected: { method: string; url: string; body: null };
};

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "spec/conformance-1.0-candidate");
const readJson = <T>(...parts: string[]) => JSON.parse(readFileSync(resolve(DIR, ...parts), "utf8")) as T;
const ext = readJson<{
  clock: string;
  jwks: Json;
  signed_offer: Json;
  offers: OfferCase[];
  key_sets: KeySetCase[];
  discovery: DiscoveryCase[];
}>("extensibility", "vectors.v1.0.json");
const requests = readJson<{ requests: RequestCase[]; nodes: unknown[] }>("offer-request", "vectors.v1.0.json");
const versions = readJson<{ discovery: { name: string; document: Json }[] }>("discovery-version", "vectors.v1.0.json");

const DOMAIN = "example-host.invalid";
const LISTS = { icannRules: ["invalid"], specification13Tlds: [] };
const clients = { supabase: null as never, reader: null as never };
// A conformant discovery document that declares "1.0".
const DISCOVERY = versions.discovery.find((c) => c.name === "version_1_0")!.document;
const DISCOVERY_URL = `https://${DOMAIN}/.well-known/vacation-rental.json`;

// The cases where this reader does not yet do what the candidate says, and
// what it does instead (measured on this tree).
const NOT_YET: Record<string, string> = {
  "offers member_in_request":
    "§5.5: a member of `request` the verifier does not know is another question, so the offer is not accepted. This reader presents the offer.",
  "offers unknown_value_of_a_known_member":
    "§5.5: a value outside the ones the text lists is refused. This reader presents an offer whose availability.source is a value it does not know.",
  "offers members_at_several_depths, nothing unrecognised is presented":
    "§5.5: a member the verifier does not recognise is never presented as verified. This reader relays an unknown member inside a row of price.breakdown.",
  "discovery jwks_url_absent":
    "§3 (ADR 0013 D13): with no jwks_url, no path is assumed. This reader fetches /.well-known/jwks.json.",
};
const options = (name: string) => (name in NOT_YET ? { todo: NOT_YET[name] } : {});

// What each vector reason reads as when the tool refuses.
const REFUSAL: Record<string, RegExp> = {
  schema_invalid: /./,
  unsupported_version: /Signed offer declares an unsupported VRP version/,
  payload_mismatch: /Signed payload does not match returned offer/,
  signature_mismatch: /JWS signature verification failed/,
  unsupported_key: /JWKS does not contain a VRP signing key/,
};

const jsonResponse = (value: unknown) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

type Seen = { method: string; url: string; body: unknown };

/** One node: its discovery document, its keys at the address the document names, and its offer endpoint. */
function serve(discovery: Json, jwks: Json, envelope: Json): Seen[] {
  const seen: Seen[] = [];
  const endpoint = typeof discovery.verified_stay_offer_endpoint === "string" ? discovery.verified_stay_offer_endpoint : null;
  const keys = typeof discovery.jwks_url === "string" ? discovery.jwks_url : null;
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    seen.push({ method, url, body: init?.body ?? null });
    if (url === DISCOVERY_URL) return jsonResponse(discovery);
    if (endpoint && url.split("?")[0] === endpoint) return jsonResponse(envelope);
    // The keys are served at the address the document names, and at the usual
    // address, so a reader that assumes a path is seen fetching it.
    if (url === keys || url === `https://${DOMAIN}/.well-known/jwks.json`) return jsonResponse(jwks);
    return new Response("not found", { status: 404 });
  });
  return seen;
}

/** The URL the reader fetched keys from: the one request that is neither the discovery document nor the offer. */
function keysFetchedFrom(seen: Seen[], discovery: Json): string | null {
  const endpoint = typeof discovery.verified_stay_offer_endpoint === "string" ? discovery.verified_stay_offer_endpoint : null;
  const other = seen.map((s) => s.url).filter((url) => url !== DISCOVERY_URL && url.split("?")[0] !== endpoint);
  assert.ok(other.length <= 1, `more than one other request: ${other.join(", ")}`);
  return other[0] ?? null;
}

const stayOf = (envelope: Json) => {
  const request = (envelope.offer as Json).request as { check_in: string; check_out: string; guests: number };
  return { checkIn: request.check_in, checkOut: request.check_out, guests: request.guests };
};

async function readOffer(stay: { checkIn: string; checkOut: string; guests: number }) {
  const result = await executeTool("vrp_get_verified_stay_offer", { domain: DOMAIN, ...stay }, clients);
  return { result, parsed: JSON.parse(result.content[0].text) as Json };
}

function assertAccepted(read: Awaited<ReturnType<typeof readOffer>>): void {
  assert.equal(read.result.isError, undefined, String(read.parsed.error));
  assert.equal(read.parsed.verified, true);
  assert.equal(read.parsed.payload_matches_offer, true);
}

function assertRefused(read: Awaited<ReturnType<typeof readOffer>>, reason: string): void {
  assert.equal(read.result.isError, true, `expected a refusal (${reason}), got ${JSON.stringify(read.parsed).slice(0, 200)}`);
  assert.match(String(read.parsed.error), REFUSAL[reason]);
  assert.equal("official_offer_summary" in read.parsed, false, "nothing of the offer is presented");
}

/** A vector path such as `offer.price.breakdown[0].weather` or `signature.note`: its last name and its value in the envelope. */
function memberAt(envelope: Json, path: string): { name: string; value: unknown } {
  const steps = path.replace(/\[(\d+)\]/g, ".$1").split(".");
  let cursor: unknown = envelope;
  for (const step of steps) cursor = (cursor as Record<string, unknown>)[step];
  assert.notEqual(cursor, undefined, `${path} is in the vector`);
  return { name: steps[steps.length - 1], value: cursor };
}

/** True when `tree` holds, at any depth, a member with this name and this value. */
function holdsMember(tree: unknown, name: string, value: unknown): boolean {
  if (tree === null || typeof tree !== "object") return false;
  if (!Array.isArray(tree) && name in tree && isDeepStrictEqual((tree as Json)[name], value)) return true;
  return Object.values(tree).some((child) => holdsMember(child, name, value));
}

describe("VRP 1.0 candidate: members, keys and addresses a verifier does not know, and the request", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["Date"], now: Date.parse(ext.clock) });
    primeHostOwnedLists(LISTS);
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  it("the vectors are the ones this file was written for", () => {
    assert.equal(ext.offers.length, 10);
    assert.equal(ext.key_sets.length, 7);
    assert.equal(ext.discovery.length, 7);
    assert.equal(requests.requests.length, 2);
    assert.equal(requests.nodes.length, 7);
    // Every name in NOT_YET is a case that runs below.
    const names = new Set([
      ...ext.offers.map((c) => `offers ${c.name}`),
      ...ext.offers.map((c) => `offers ${c.name}, nothing unrecognised is presented`),
      ...ext.discovery.map((c) => `discovery ${c.name}`),
    ]);
    for (const name of Object.keys(NOT_YET)) assert.ok(names.has(name), `${name} is not a case`);
  });

  // -------------------------------------------------------------------------
  // §5.5, §5.6: ten responses of the offer endpoint.

  for (const c of ext.offers) {
    const name = `offers ${c.name}`;
    it(`${name}: ${c.expected.accepted ? "accepted" : `not accepted (${c.expected.reason})`}`, options(name), async () => {
      serve(DISCOVERY, ext.jwks, c.input);
      const read = await readOffer(stayOf(c.input));
      if (c.expected.accepted) assertAccepted(read);
      else assertRefused(read, c.expected.reason!);
    });

    if (c.expected.accepted && c.expected.unrecognized.length > 0) {
      const presented = `${name}, nothing unrecognised is presented`;
      it(presented, options(presented), async () => {
        serve(DISCOVERY, ext.jwks, c.input);
        const read = await readOffer(stayOf(c.input));
        assertAccepted(read);
        for (const path of c.expected.unrecognized) {
          const { name: member, value } = memberAt(c.input, path);
          assert.equal(holdsMember(read.parsed, member, value), false, `${path} is in the tool's answer`);
        }
      });
    }
  }

  // -------------------------------------------------------------------------
  // §3: the same signed offer, read with seven key sets.

  for (const c of ext.key_sets) {
    it(`key_sets ${c.name}: ${c.expected.accepted ? "accepted" : `not accepted (${c.expected.reason})`}`, async () => {
      serve(DISCOVERY, c.jwks, ext.signed_offer);
      const read = await readOffer(stayOf(ext.signed_offer));
      if (c.expected.accepted) {
        assertAccepted(read);
      } else {
        // A key set with no VRP signing key is refused as a whole, whether the
        // vector calls it an unsupported key or a schema-invalid set.
        assertRefused(read, "unsupported_key");
      }
    });
  }

  // -------------------------------------------------------------------------
  // §3, D13: the keys are fetched from the address the discovery document names.

  for (const c of ext.discovery) {
    const name = `discovery ${c.name}`;
    it(`${name}: ${c.expected.keys_from ?? `no keys fetched (${c.expected.reason})`}`, options(name), async () => {
      const seen = serve(c.document, ext.jwks, ext.signed_offer);
      const read = await readOffer(stayOf(ext.signed_offer));
      assert.equal(keysFetchedFrom(seen, c.document), c.expected.keys_from);
      if (c.expected.keys_from === null) {
        assert.equal(read.result.isError, true);
        assert.equal("official_offer_summary" in read.parsed, false, "nothing of the offer is presented");
      } else {
        assertAccepted(read);
      }
    });
  }

  // -------------------------------------------------------------------------
  // §4, D10: the request for an offer.

  for (const c of requests.requests) {
    it(`request ${c.name}: ${c.expected.method}, the stay in the query, no body`, async () => {
      const seen = serve({ ...DISCOVERY, verified_stay_offer_endpoint: c.endpoint }, ext.jwks, ext.signed_offer);
      await readOffer({ checkIn: c.stay.check_in, checkOut: c.stay.check_out, guests: c.stay.guests });
      const asked = seen.filter((s) => s.url.split("?")[0] === c.endpoint);
      assert.equal(asked.length, 1, "one request to the offer endpoint");
      assert.equal(asked[0].method, c.expected.method);
      assert.equal(asked[0].url, c.expected.url);
      assert.equal(asked[0].body, c.expected.body);
    });
  }
});
