import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { GTLDS_URL, PSL_URL } from "@vacationrentalprotocol/vrp-verify";
import { fetchVerifiedOffer } from "./offer.mjs";

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const vector = read("./fixtures/01-valid-fresh.json");
const { canonical_domain: domain, request, booking, valid_until: expiry } = vector.input.offer;
const args = [domain, request.check_in, request.check_out, request.guests];
const discoveryUrl = `https://${domain}/.well-known/vacation-rental.json`;
const discovery = {
  protocol: "vacation-rental-protocol",
  protocol_version: vector.input.protocol_version,
  canonical_domain: domain,
  jwks_url: `https://${domain}/.well-known/jwks.json`,
  verified_stay_offer_endpoint: `https://${domain}/api/verified-stay-offer`,
};
const offerUrl = new URL(discovery.verified_stay_offer_endpoint);
for (const [name, value] of Object.entries(request)) offerUrl.searchParams.set(name, String(value));

function fixtureFetch(overrides = new Map()) {
  const responses = new Map([
    [discoveryUrl, () => Response.json(discovery)],
    [discovery.jwks_url, () => Response.json(vector.jwks)],
    [offerUrl.href, () => Response.json(vector.input)],
    [PSL_URL, () => new Response("// ===BEGIN ICANN DOMAINS===\ninvalid\n// ===END ICANN DOMAINS===\n")],
    [GTLDS_URL, () => Response.json({ gTLDs: [{ gTLD: "examplebrand", specification13: true }] })],
    ...overrides,
  ]);
  return async (url, options) => {
    assert.equal(options?.method ?? "GET", "GET");
    assert.notEqual(options?.redirect, "follow");
    assert.ok(responses.has(String(url)), `Unexpected fetch: ${url}`);
    return responses.get(String(url))();
  };
}

const run = (overrides, now = vector.clock) => fetchVerifiedOffer(...args, {
  fetcher: fixtureFetch(overrides),
  now,
});

test("verifies the existing VRP vector and returns only the signed quote", async () => {
  const result = await run();
  assert.equal(result.domain, domain);
  assert.equal(result.check_in, request.check_in);
  assert.equal(result.check_out, request.check_out);
  assert.equal(result.guests, request.guests);
  assert.equal(result.total, "1234.00");
  assert.equal(result.currency, "EUR");
  assert.equal(result.rules, null);
  assert.equal(result.terms, null);
  assert.equal(result.booking_url, booking.direct_booking_url);
  assert.equal(result.valid_until, expiry);
});

test("rejects a changed total in the returned offer (payload_offer_mismatch)", async () => {
  const changed = structuredClone(vector.input);
  changed.offer.price.agent_total += 1;
  await assert.rejects(run(new Map([[offerUrl.href, () => Response.json(changed)]])), {
    message: "Offer rejected: payload_offer_mismatch",
  });
});

test("rejects an otherwise valid offer requested for a different guest count", async () => {
  const wrongStayUrl = new URL(offerUrl);
  const guests = request.guests + 1;
  wrongStayUrl.searchParams.set("guests", String(guests));
  const fetcher = fixtureFetch(new Map([[wrongStayUrl.href, () => Response.json(vector.input)]]));
  await assert.rejects(fetchVerifiedOffer(domain, request.check_in, request.check_out, guests, {
    fetcher,
    now: vector.clock,
  }), { message: "Offer rejected: request_mismatch" });
});

test("rejects an offer at its expiry", async () => {
  await assert.rejects(run(undefined, expiry), { message: "Offer rejected: expired" });
});

test("follows a discovery redirect to www on the same host domain", async () => {
  const wwwUrl = `https://www.${domain}/.well-known/vacation-rental.json`;
  const result = await run(new Map([
    [discoveryUrl, () => Response.redirect(wwwUrl)],
    [wwwUrl, () => Response.json(discovery)],
  ]));
  assert.equal(result.domain, domain);
});

test("checks the redirect target before fetching it", async () => {
  await assert.rejects(run(new Map([
    [discovery.jwks_url, () => Response.redirect("https://other.invalid/jwks.json")],
  ])), { message: "VRP node URL must stay on the host domain over HTTPS" });
});
