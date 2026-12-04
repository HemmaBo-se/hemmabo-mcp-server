import { isIP } from "node:net";
import { pathToFileURL } from "node:url";
import {
  GTLDS_URL,
  PSL_URL,
  checkHostOwned,
  icannRulesFromPsl,
  quoteChecks,
  specification13FromGtlds,
  verifyOffer,
} from "@vacationrentalprotocol/vrp-verify";

const DISCOVERY_PATH = "/.well-known/vacation-rental.json";
const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

function nodeUrl(value, domain, base) {
  if (typeof value !== "string" || !value) throw new Error("Missing VRP node URL");
  const url = new URL(value, base);
  if (
    url.protocol !== "https:" || url.port || url.username || url.password ||
    (url.hostname !== domain && url.hostname !== `www.${domain}`)
  ) {
    throw new Error("VRP node URL must stay on the host domain over HTTPS");
  }
  return url;
}

async function fetchNodeJson(url, domain, fetcher, label) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetcher(url, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal,
    });
    if (!REDIRECT_STATUS.has(response.status)) {
      if (!response.ok) throw new Error(`${label}: HTTP ${response.status}`);
      return response.json();
    }
    await response.body?.cancel();
    if (redirects === MAX_REDIRECTS) throw new Error(`${label}: too many redirects`);
    url = nodeUrl(response.headers.get("location"), domain, url);
  }
}

async function fetchList(url, fetcher) {
  const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Domain rules: ${new URL(url).hostname} returned HTTP ${response.status}`);
  return response;
}

function isDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function directTotal({ currency, agent_total: amount, minor_unit: minorUnit }) {
  if (
    typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) || currency.length !== 3 ||
    !Number.isSafeInteger(amount) || amount < 0 || typeof minorUnit !== "boolean"
  ) {
    throw new Error("The signed offer has no usable direct total");
  }
  if (!minorUnit) return String(amount);

  const { maximumFractionDigits: places } = new Intl.NumberFormat("en", {
    style: "currency",
    currency,
  }).resolvedOptions();
  if (places === 0) return String(amount);
  const digits = String(amount).padStart(places + 1, "0");
  return `${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

export async function fetchVerifiedOffer(domain, checkIn, checkOut, guests, {
  fetcher = fetch,
  now,
} = {}) {
  if (typeof domain !== "string" || !/^[a-z0-9.-]+$/.test(domain) || !domain.includes(".") ||
      domain.endsWith(".") || isIP(domain) || new URL(`https://${domain}`).hostname !== domain) {
    throw new Error("Use the host's canonical domain in lowercase ASCII, without a scheme or path");
  }
  if (!isDate(checkIn) || !isDate(checkOut) || checkOut <= checkIn) {
    throw new Error("Use real YYYY-MM-DD dates, with check-out after check-in");
  }
  if (!Number.isSafeInteger(guests) || guests < 1) throw new Error("Guests must be a positive integer");

  const discoveryUrl = new URL(`https://${domain}${DISCOVERY_PATH}`);
  const discovery = await fetchNodeJson(discoveryUrl, domain, fetcher, "Discovery");
  if (discovery?.protocol !== "vacation-rental-protocol" ||
      discovery.protocol_version !== "0.1" || discovery.canonical_domain !== domain) {
    throw new Error("Discovery must declare VRP 0.1 and name the requested domain");
  }

  const jwksUrl = nodeUrl(discovery.jwks_url, domain);
  const offerUrl = nodeUrl(discovery.verified_stay_offer_endpoint, domain);
  const [icannRules, specification13Tlds] = await Promise.all([
    fetchList(PSL_URL, fetcher).then(async (response) => icannRulesFromPsl(await response.text())),
    fetchList(GTLDS_URL, fetcher).then(async (response) => specification13FromGtlds(await response.json())),
  ]);
  const hostOwnedLists = { icannRules, specification13Tlds };
  const domainFailure = checkHostOwned(domain, hostOwnedLists);
  if (domainFailure) throw new Error(`Host domain rejected: ${domainFailure}`);

  const request = { check_in: checkIn, check_out: checkOut, guests };
  for (const [name, value] of Object.entries(request)) offerUrl.searchParams.set(name, String(value));
  const jwks = await fetchNodeJson(jwksUrl, domain, fetcher, "Signing keys");
  const envelope = await fetchNodeJson(offerUrl, domain, fetcher, "Offer");
  if (envelope?.kind !== "signed_verified_stay_offer" || envelope.protocol_version !== "0.1" ||
      !envelope.offer || typeof envelope.signature?.jws !== "string") {
    throw new Error("Expected a VRP 0.1 signed offer envelope");
  }

  const result = verifyOffer({ envelope, jwks, now });
  const quote = quoteChecks(result, { domain, hostOwnedLists, request, now });
  if (!quote.ok) {
    const reason = result.code ?? result.reasons[0] ?? quote.failures.join(", ");
    throw new Error(`Offer rejected: ${reason}`);
  }

  const signed = result.payload;
  if (signed.kind !== "verified_stay_offer" || signed.protocol_version !== "0.1") {
    throw new Error("Expected a VRP 0.1 signed offer payload");
  }
  if (signed.calendar_freshness?.safe === false) throw new Error("Signed calendar freshness is unsafe");

  return {
    domain: signed.canonical_domain,
    check_in: signed.request.check_in,
    check_out: signed.request.check_out,
    guests: signed.request.guests,
    total: directTotal(signed.price),
    currency: signed.price.currency,
    rules: signed.rules ?? null,
    terms: signed.terms ?? null,
    booking_url: signed.booking.direct_booking_url,
    valid_until: signed.valid_until,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [domain, checkIn, checkOut, guests, ...extra] = process.argv.slice(2);
  try {
    if (extra.length || !/^[1-9]\d*$/.test(guests ?? "")) {
      throw new Error("Usage: node offer.mjs <domain> <check-in> <check-out> <guests>");
    }
    const offer = await fetchVerifiedOffer(domain, checkIn, checkOut, Number(guests));
    console.log(JSON.stringify(offer, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
