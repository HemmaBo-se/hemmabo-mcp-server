import { currencyMinorDigits } from "./currency-minor-digits.js";
import { offerStatusMessages } from "./offer-status.js";
import { WIDGET_PAYLOAD_META_KEY } from "./chatgpt-surface.js";

export const VERIFIED_STAY_OFFER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>HemmaBo verified stay offer</title>
<style>
  :root {
    color-scheme: dark;
    --stage: #060D18;
    --navy: #0B1626;
    --navy-2: #101B30;
    --navy-3: #1A2A44;
    --hairline: #2A3A52;
    --gold: #C9A84C;
    --gold-soft: #C9B98A;
    --gold-deep: #8A6D1F;
    --paper: #F5EFE2;
    --paper-ink: #0B1626;
    --paper-warm: #4A4436;
    --paper-mute: #8A7B5A;
    --ivory: #F5EFE2;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 6px;
    background: transparent;
    color: var(--ivory);
    font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  }
  #root.loading {
    min-height: 120px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 13px;
    color: var(--gold-soft);
    background: var(--stage);
    border-radius: 14px;
  }
  .stage {
    position: relative;
    width: min(100%, 720px);
    margin: 0 auto;
    background: var(--stage);
    border-radius: 14px;
    padding: 20px 24px 16px;
    overflow: hidden;
  }
  .streak {
    position: absolute;
    left: -8%;
    right: -8%;
    top: 46%;
    height: 2px;
    background: linear-gradient(90deg, rgba(201,168,76,0) 0%, rgba(201,168,76,0.35) 35%, rgba(232,217,168,0.75) 50%, rgba(201,168,76,0.35) 65%, rgba(201,168,76,0) 100%);
    pointer-events: none;
  }
  .letter {
    position: relative;
    display: flex;
    min-height: 188px;
    border: 1px solid var(--gold);
    border-bottom: none;
    border-radius: 8px 8px 0 0;
    overflow: hidden;
  }
  .photo {
    position: relative;
    width: 41%;
    min-width: 190px;
    background: var(--navy-3);
    cursor: pointer;
  }
  .photo img { width: 100%; height: 100%; object-fit: cover; display: block; transition: opacity 0.45s ease; }
  .paper {
    flex: 1;
    min-width: 0;
    background: var(--paper);
    color: var(--paper-ink);
    padding: 15px 18px 12px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: 6px;
  }
  .lname {
    font-family: Georgia, "Times New Roman", serif;
    font-size: 21px;
    line-height: 1.1;
    color: var(--paper-ink);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .lloc {
    font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    font-size: 10px;
    letter-spacing: 2px;
    text-transform: uppercase;
    color: var(--paper-mute);
    margin-top: 3px;
  }
  .lmatch {
    font-family: Georgia, serif;
    font-style: italic;
    font-size: 13px;
    line-height: 1.45;
    color: var(--paper-warm);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .ldates {
    font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    font-size: 10.5px;
    letter-spacing: 1px;
    text-transform: uppercase;
    color: var(--paper-ink);
  }
  .lrow {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .price {
    font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    font-size: 16px;
    color: var(--gold-deep);
    white-space: nowrap;
  }
  .lapprox {
    font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    font-size: 10.5px;
    color: var(--paper-warm);
    margin-top: 2px;
  }
  .cta {
    display: inline-block;
    background: linear-gradient(180deg, #E3C46A 0%, #C9A84C 55%, #B8932F 100%);
    color: var(--navy);
    font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    font-size: 11px;
    letter-spacing: 1px;
    text-transform: uppercase;
    padding: 9px 14px;
    border-radius: 4px;
    text-decoration: none;
    white-space: nowrap;
  }
  .cta:hover { filter: brightness(1.06); }
  .notice {
    background: var(--paper);
    color: #7A4A22;
    border: 1px solid var(--gold);
    border-bottom: none;
    font-size: 12px;
    padding: 8px 14px;
    border-radius: 8px 8px 0 0;
  }
  .notice + .letter { border-radius: 0; }
  .unfold {
    max-height: 0;
    overflow: hidden;
    -webkit-overflow-scrolling: touch;
    transition: max-height 0.55s ease;
    border-left: 1px solid var(--gold);
    border-right: 1px solid var(--gold);
    background: #0C1830;
  }
  .unfold.open { overflow-y: auto; }
  .unfold-in { padding: 13px 16px; display: flex; flex-direction: column; gap: 10px; }
  .gal { display: grid; grid-template-columns: repeat(4, 1fr); gap: 7px; }
  .gthumb {
    height: 58px;
    border-radius: 5px;
    object-fit: cover;
    width: 100%;
    cursor: pointer;
    background: var(--navy-3);
  }
  .chips2 { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 12px; color: var(--gold-soft); }
  .fact2 { font-size: 11.5px; color: #7C8CA3; }
  /* W5c villkorssymmetrin: cancellation line on the card + the three quiet
     groups (What's included / Good to know / Terms) in the unfolded view. */
  .lcancel { font-size: 11.5px; color: #9AA8BC; margin-top: 2px; }
  .grp { border-top: 1px solid rgba(244,181,63,0.18); padding-top: 8px; }
  .grph { font-size: 10.5px; letter-spacing: 0.12em; text-transform: uppercase; color: #8FA0B8; margin-bottom: 3px; font-weight: 600; }
  .grpb { font-size: 12.5px; color: var(--gold-soft); line-height: 1.55; }
  .lpitch {
    font-family: Georgia, serif;
    font-style: italic;
    font-size: 12.5px;
    line-height: 1.5;
    color: var(--gold-soft);
  }
  .lip {
    position: relative;
    height: 46px;
    background: var(--navy-2);
    border: 1px solid var(--hairline);
    border-radius: 0 0 8px 8px;
    overflow: hidden;
  }
  .fold-l, .fold-r {
    position: absolute;
    top: 0;
    width: 50%;
    height: 100%;
    pointer-events: none;
  }
  .fold-l { left: 0; border-right: 1px solid #223050; transform: skewX(38deg); transform-origin: top left; }
  .fold-r { right: 0; border-left: 1px solid #223050; transform: skewX(-38deg); transform-origin: top right; }
  .lipbtn {
    position: absolute;
    inset: 0;
    width: 100%;
    background: transparent;
    border: none;
    color: var(--gold-soft);
    font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    font-size: 10.5px;
    letter-spacing: 2px;
    text-transform: uppercase;
    cursor: pointer;
  }
  .hbcoin {
    display: block;
    position: absolute;
    right: 26px;
    bottom: 20px;
    width: 52px;
    height: 52px;
    perspective: 340px;
    cursor: pointer;
    z-index: 3;
  }
  .hbcoin-in {
    position: relative;
    width: 100%;
    height: 100%;
    transform-style: preserve-3d;
    animation: hbspin 5.5s linear infinite;
  }
  .hbf, .hbb {
    position: absolute;
    inset: 0;
    border-radius: 50%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    -webkit-backface-visibility: hidden;
    backface-visibility: hidden;
    background: radial-gradient(circle at 32% 30%, #F4E7B4 0%, #E3C46A 34%, #C9A84C 62%, #9A7B24 100%);
    border: 2px solid #E8D9A8;
    color: #5C4A12;
    box-shadow: 0 3px 10px rgba(0,0,0,0.45);
  }
  .hbf::after, .hbb::after {
    content: "";
    position: absolute;
    inset: 5px;
    border-radius: 50%;
    border: 1px solid rgba(138,109,31,0.55);
    pointer-events: none;
  }
  .hbb { transform: rotateY(180deg); }
  .hbf span {
    font-family: Georgia, serif;
    font-size: 15px;
    letter-spacing: 1px;
  }
  .hbb span {
    font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    font-size: 8px;
    letter-spacing: 0.5px;
  }
  @keyframes hbspin { to { transform: rotateY(360deg); } }
  @media (prefers-reduced-motion: reduce) { .hbcoin-in { animation: none; } }
  .full-hero { position: relative; height: 230px; border-radius: 8px 8px 0 0; overflow: hidden; border: 1px solid var(--gold); border-bottom: none; background: var(--navy-3); }
  .full-hero img { width: 100%; height: 100%; object-fit: cover; display: block; transition: opacity 0.45s ease; }
  @media (max-width: 560px) {
    .stage { padding: 14px 14px 12px; }
    .letter { flex-direction: column; min-height: 0; }
    .photo { width: 100%; min-width: 0; height: 150px; }
    .lname { white-space: normal; }
    .hbcoin { right: 16px; bottom: 16px; width: 46px; height: 46px; }
    #root[dir="rtl"] .hbcoin { right: auto; left: 16px; }
  }
  [dir="rtl"] .hbcoin { right: auto; left: 26px; }
  [dir="rtl"] .price { unicode-bidi: isolate; direction: ltr; }
</style>
</head>
<body>
<div id="root" class="loading"></div>
<script>
  var rpcNextId = 1;
  var hostInitialized = false;
  var initializeId;
  var TOOL_LABELS = [
    "Search", "Availability", "Similar", "Compare",
    "Host price", "Direct URL", "Host domain", "Stripe host",
    "Policy", "Status", "VRP", "Verify node", "Stay offer"
  ];

  function getData() {
    try {
      var w = window;
      if (w.openai && w.openai.toolOutput) return enrichData(w.openai.toolOutput, w.openai.toolResponseMetadata);
      if (w.openai && w.openai.toolResponseMetadata) {
        var meta = w.openai.toolResponseMetadata;
        var full = meta.mcp_tool_result || meta.call_tool_result || meta;
        if (full && full.isError) return errorPayload(full);
        if (full && full.structuredContent) return enrichData(full.structuredContent, full._meta || meta);
        if (full && full.content) return enrichData(parseContent(full.content), full._meta || meta);
      }
    } catch (e) {}
    return null;
  }

  function objectValue(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  }

  function enrichData(data, meta) {
    // ADR 0020: on /mcp/chatgpt the model reads a short summary and the full
    // result reaches the widget only in _meta, also when a host message
    // carries the summary without it.
    var sourceMeta = objectValue(meta);
    // The result being delivered decides. Metadata from an earlier offer
    // must never turn an error or a blocked summary into a bookable stay.
    var envelope = sourceMeta && (sourceMeta.mcp_tool_result || sourceMeta.call_tool_result || sourceMeta);
    if (envelope && envelope.isError) return errorPayload(envelope);
    if (!data || data.error || data.bookable === false || data.verified !== true || data.fresh !== true) return data;
    var full = objectValue(sourceMeta && sourceMeta["${WIDGET_PAYLOAD_META_KEY}"]);
    var fullSummary = full && full.official_offer_summary;
    var base = fullSummary && fullSummary.bookable === true && data.bookable === true && full.domain === data.domain &&
      full.checkIn === data.checkIn && full.checkOut === data.checkOut && full.guests === data.guests &&
      fullSummary.valid_until === data.valid_until && fullSummary.direct_booking_url === data.direct_booking_url &&
      fullSummary.price && data.price && fullSummary.price.total === data.price.total &&
      fullSummary.price.currency === data.price.currency ? full : data;
    if (!base || !sourceMeta || (base === data && !data.official_offer_summary)) return base || data;
    var enriched = Object.assign({}, base);
    if (!enriched.offer && sourceMeta.offer) enriched.offer = sourceMeta.offer;
    if (!enriched.signed_verified_stay_offer && sourceMeta.signed_verified_stay_offer) {
      enriched.signed_verified_stay_offer = sourceMeta.signed_verified_stay_offer;
    }
    return enriched;
  }

  function parseContent(content) {
    try {
      var item = Array.isArray(content) ? content[0] : null;
      if (item && item.text) return JSON.parse(item.text);
    } catch (e) {}
    return null;
  }

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function asArray(value) {
    return Array.isArray(value) ? value : [];
  }

  function cleanDomain(value) {
    if (!value) return "";
    try {
      var url = /^https?:\\/\\//.test(value) ? new URL(value) : new URL("https://" + value);
      return url.hostname.replace(/^www\\./, "");
    } catch (e) {
      return String(value).replace(/^https?:\\/\\//, "").replace(/^www\\./, "").split("/")[0];
    }
  }

  function titleFromDomain(domain) {
    var cleaned = cleanDomain(domain);
    if (!cleaned) return "Verified stay";
    return cleaned.split(".")[0].replace(/-/g, " ").replace(/\\b\\w/g, function (m) { return m.toUpperCase(); });
  }

  function nightsBetween(checkIn, checkOut) {
    if (!checkIn || !checkOut) return null;
    var a = Date.parse(checkIn + "T00:00:00Z");
    var b = Date.parse(checkOut + "T00:00:00Z");
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return null;
    return Math.round((b - a) / 86400000);
  }

  // 2026-07-26 (second pass): offer.language (the vrp_get_verified_stay_offer
  // "language" arg) is only ever present when the MODEL chose to send it —
  // optional, unenforceable from a tool description alone. A guest recording
  // showed the model omit it, so the whole card fell back to
  // navigator.language (the RENDERING DEVICE's OS/browser locale) — Swedish
  // on that machine — while the amenity row (server-baked before the widget
  // ever loads) fell back to English, producing a visibly split-language
  // card. Per OpenAI's own Apps SDK docs (developers.openai.com/plugins/
  // build/chatgpt-ui, "Widget localization"): "The host mirrors the locale
  // to document.documentElement.lang." That is ChatGPT's own signal for the
  // GUEST's actual locale, set unconditionally for every user regardless of
  // what the model does — a strictly better fallback than navigator.language
  // (the host machine's locale). navigator.language stays the last-resort
  // fallback for hosts/clients that don't set documentElement.lang.
  function hostLocaleSignal() {
    try {
      var docLang = document.documentElement && document.documentElement.lang;
      if (docLang) return String(docLang).toLowerCase();
    } catch (e) {}
    try { return (navigator.language || "").toLowerCase(); } catch (e) { return ""; }
  }

  var LOCALE_BY_LANGUAGE = {
    sv: "sv-SE", en: "en-GB", de: "de-DE", fr: "fr-FR", da: "da-DK",
    no: "nb-NO", fi: "fi-FI", nl: "nl-NL", es: "es-ES", it: "it-IT",
    pl: "pl-PL", ar: "ar"
  };
  function localeForLanguage(lang) {
    var code = String(lang || "").toLowerCase().slice(0, 2);
    return LOCALE_BY_LANGUAGE[code];
  }

  function formatDate(value, lang) {
    if (!value) return "";
    try {
      return new Intl.DateTimeFormat(localeForLanguage(lang), { month: "short", day: "numeric" }).format(new Date(value + "T00:00:00"));
    } catch (e) {
      return value;
    }
  }

  function formatRange(checkIn, checkOut, lang) {
    if (!checkIn && !checkOut) return widgetStrings(lang).datesTbc;
    if (!checkOut) return formatDate(checkIn, lang);
    return formatDate(checkIn, lang) + " - " + formatDate(checkOut, lang);
  }

  var currencyMinorDigits = ${JSON.stringify(currencyMinorDigits)};

  function money(amount, currency, lang) {
    if (amount == null) return widgetStrings(lang).pricePending;
    var digits = Number.isInteger(amount) ? 0 : (currencyMinorDigits[String(currency).toUpperCase()] ?? 2);
    var locale = localeForLanguage(lang);
    try {
      return new Intl.NumberFormat(locale, {
        style: "currency",
        currency: currency || "SEK",
        minimumFractionDigits: digits,
        maximumFractionDigits: digits
      }).format(amount);
    } catch (e) {
      return new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount) + " " + (currency || "");
    }
  }

  function bestListing(data) {
    var pools = [
      asArray(data.properties),
      asArray(data.similarProperties),
      asArray(data.comparison)
    ];
    var unavailable = asArray(data.unavailableMatches);
    for (var i = 0; i < pools.length; i += 1) {
      for (var j = 0; j < pools[i].length; j += 1) {
        if (pools[i][j] && pools[i][j].available !== false) return pools[i][j];
      }
    }
    return unavailable[0] || pools[0][0] || pools[1][0] || pools[2][0] || {};
  }

  function firstImageFrom(value) {
    if (!value) return "";
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i += 1) {
        var img = firstImageFrom(value[i]);
        if (img) return img;
      }
    }
    if (typeof value === "object") {
      return value.url || value.src || value.image || value.href || "";
    }
    return "";
  }

  function collectImagesFrom(value, out) {
    if (!value) return out;
    if (typeof value === "string") {
      if (value && out.indexOf(value) === -1) out.push(value);
      return out;
    }
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i += 1) collectImagesFrom(value[i], out);
      return out;
    }
    if (typeof value === "object") {
      collectImagesFrom(value.url || value.src || value.image || value.href || "", out);
    }
    return out;
  }

  function normalizeOffer(data) {
    data = data || {};
    var listing = bestListing(data);
    var offer = data.offer || {};
    var summary = data.official_offer_summary || {};
    // Both MCP surfaces expose the server-normalized total in major units.
    var price = summary.price || data.price || {};
    var property = summary.property || offer.property || data.property || listing || {};
    var domain = cleanDomain(property.domain || listing.domain || data.propertyDomain || data.domain || offer.canonical_domain || offer.node_id || "");
    var checkIn = data.checkIn || data.check_in || offer.check_in || (offer.request && offer.request.check_in) || listing.checkIn || listing.check_in;
    var checkOut = data.checkOut || data.check_out || offer.check_out || (offer.request && offer.request.check_out) || listing.checkOut || listing.check_out;
    var guests = data.guests || offer.guests || (offer.request && offer.request.guests) || listing.guests;
    var currency = price.currency || data.currency || listing.currency || "SEK";
    var finalAmount = Number.isFinite(price.total) ? price.total : null;
    var directUrl = (data.official_offer_summary || data).direct_booking_url;
    var images = [
      data.widget_media && data.widget_media.images,
      data.media && data.media.images,
      summary.media && summary.media.images,
      property.image, property.heroImage, property.hero_image, property.image_url,
      property.photos, property.images, property.gallery,
      listing.image, listing.heroImage, listing.hero_image, listing.image_url, listing.photos, listing.images
    ];
    var imageList = [];
    for (var i = 0; i < images.length; i += 1) {
      collectImagesFrom(images[i], imageList);
    }
    imageList = imageList.slice(0, 8);
    return {
      name: property.name || listing.name || data.propertyName || titleFromDomain(domain),
      domain: domain,
      city: property.city || listing.city || "",
      region: property.region || listing.region || "",
      country: property.country || listing.country || "",
      propertyType: property.propertyType || property.type || listing.propertyType || "",
      maxGuests: property.maxGuests || property.max_guests || listing.maxGuests || "",
      checkIn: checkIn,
      checkOut: checkOut,
      guests: guests,
      nights: data.nights || listing.nights || (offer.request && offer.request.nights) || nightsBetween(checkIn, checkOut),
      currency: currency,
      finalAmount: finalAmount,
      directUrl: directUrl,
      logo: property.logo_url || property.logo || listing.logo_url || (summary.property && summary.property.logo_url) || "",
      amenities: asArray(property.amenities).filter(function (a) { return typeof a === "string" && !!a; }).map(function (a) { return String(a).indexOf("_") === -1 ? a : a.split("_").join(" ").replace(/^./, function (c) { return c.toUpperCase(); }); }).slice(0, 4),
      image: imageList[0] || "",
      images: imageList,
      // W5c villkorssymmetrin: the host's starred "Det lilla extra", the
      // SIGNED terms + minimum age (class verifiable, from the offer JWS via
      // the summary), the verbatim refund ladder, and stay times. All
      // absence-safe: older nodes without these fields render exactly as
      // before (unknown is never invented into a yes or a no).
      starred: asArray(property.starred_amenities).filter(function (a) { return typeof a === "string" && !!a; }).slice(0, 8),
      // The explicit language the vrp_get_verified_stay_offer call was made
      // with (vrp_get_verified_stay_offer's "language" arg, echoed back by the
      // tool) is the strongest signal when the model actually sends it, but
      // it's optional — when absent, prefer the HOST's own locale signal
      // (document.documentElement.lang, set by ChatGPT for every guest
      // regardless of model behavior) over the rendering device's
      // navigator.language. See hostLocaleSignal() above.
      language: (typeof data.language === "string" && data.language) || hostLocaleSignal(),
      terms: (summary.terms && typeof summary.terms === "object") ? summary.terms : null,
      minAge: (typeof summary.minimum_guest_age === "number" && summary.minimum_guest_age > 0) ? Math.floor(summary.minimum_guest_age) : null,
      refund: Array.isArray(summary.refund_schedule) ? summary.refund_schedule : null,
      checkInTime: (summary.stay_details && typeof summary.stay_details.check_in_time === "string") ? summary.stay_details.check_in_time : "",
      checkOutTime: (summary.stay_details && typeof summary.stay_details.check_out_time === "string") ? summary.stay_details.check_out_time : "",
      // Display-only ≈ translation of the total into the guest's currency
      // (ADR 2026-08-06): an annotation beside the node-currency price —
      // never a replacement for it, never presented as exact. Absent field
      // renders exactly as before.
      approx: (data.approx_guest_price && typeof data.approx_guest_price === "object") ? data.approx_guest_price : null
    };
  }

  function sendFollowUp(prompt) {
    try {
      if (window.openai && typeof window.openai.sendFollowUpMessage === "function") {
        window.openai.sendFollowUpMessage({ prompt: prompt, scrollToBottom: true });
        return;
      }
    } catch (e) {}
    window.parent.postMessage({
      jsonrpc: "2.0",
      method: "ui/message",
      params: { role: "user", content: [{ type: "text", text: prompt }] }
    }, "*");
  }

  function tryHostOpen(href) {
    if (!href) return false;
    try {
      if (window.openai && typeof window.openai.openExternal === "function") {
        window.openai.openExternal({ href: href, redirectUrl: false });
        return true;
      }
    } catch (e) {}
    // MCP Apps host (Claude): no window.openai. The documented way to open a
    // link is the ui/open-link request, JSON-RPC over postMessage; the host
    // opens the URL in a new tab, behind a confirmation modal unless the
    // origin is on the listing's allowed link URIs. Sent whenever the widget
    // runs inside a host frame, whether or not the host has answered
    // ui/initialize: a host that ignores it loses nothing. The anchor's own
    // target="_blank" is prevented only when the host is known to be there,
    // so a host opens the link once; a sandboxed frame blocks the anchor
    // anyway (measured 2026-10-26 in Claude: the button did nothing).
    if (window.parent && window.parent !== window) {
      postToHost({ jsonrpc: "2.0", id: rpcNextId++, method: "ui/open-link", params: { url: href } });
      return hostInitialized;
    }
    return false;
  }

  function setLoading(message) {
    var root = document.getElementById("root");
    root.className = "loading";
    root.textContent = message || widgetStrings(hostLocaleSignal()).loading;
  }

  function postToHost(payload) {
    try { window.parent.postMessage(payload, "*"); } catch (e) {}
  }

  function errorPayload(result) {
    var body = objectValue(result.structuredContent) || parseContent(result.content) || {};
    return { error: true, code: body.code, language: body.language };
  }

  function applyToolPayload(params) {
    if (!params) return false;
    var payload = params.isError ? errorPayload(params) : params.structuredContent || parseContent(params.content) || { error: true };
    render(enrichData(payload, params._meta));
    return true;
  }

  function sendUiInitialize() {
    var id = rpcNextId++;
    postToHost({
      jsonrpc: "2.0",
      id: id,
      method: "ui/initialize",
      params: {
        protocolVersion: "2026-01-26",
        appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
        appInfo: { name: "HemmaBo verified stay offer", version: "1.0.0" }
      }
    });
    return id;
  }

  function handleHostMessage(event) {
    var message = event.data;
    if (!message || message.jsonrpc !== "2.0") return;

    if (message.id === initializeId && message.result && !hostInitialized) {
      hostInitialized = true;
      postToHost({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
      if (!hbLastData) {
        var cached = getData();
        if (cached) render(cached);
      }
      return;
    }

    if (message.method === "ui/notifications/tool-result") {
      applyToolPayload(message.params);
      return;
    }

    if (message.method === "ui/notifications/tool-input") {
      var args = (message.params && message.params.arguments) || {};
      if (args.domain && !document.querySelector(".shell")) {
        setLoading(widgetStrings(args.language || hostLocaleSignal()).verifying.replace("{domain}", cleanDomain(args.domain)));
      }
    }
  }

  function bootWidget() {
    initializeId = sendUiInitialize();
    var cached = getData();
    if (cached) {
      render(cached);
      return;
    }
    setLoading();
  }

  var hbLastData = null;
  var expiryTimer;
  var statusMessages = ${JSON.stringify(offerStatusMessages)};
  function currentDisplayMode() {
    try {
      if (window.openai && window.openai.displayMode) return window.openai.displayMode;
    } catch (e) {}
    return window.__hbDisplayMode || "inline";
  }

  function requestFullscreen() {
    window.__hbDisplayMode = "fullscreen";
    try {
      if (window.openai && typeof window.openai.requestDisplayMode === "function") {
        window.openai.requestDisplayMode({ mode: "fullscreen" });
      }
    } catch (e) {}
    if (hbLastData) render(hbLastData);
  }

  // CEO-LOCKED guest source-boundary copy — mirror of lib/vrp-trust-copy.ts
  // (SoT: hemmabo-smart-stays docs/CANONICAL_TRUST_LAYER_COPY.md \u00a74b).
  // Rendered verbatim in the guest's language; en is the explicit fallback.
  var GUEST_COPY = {
    sv: "V\u00e4lkommen till {nameGenitive} egen officiella bokningssida. H\u00e4r bokar du direkt hos v\u00e4rden \u2013 utan mellanh\u00e4nder. Priset du ser kommer direkt fr\u00e5n v\u00e4rden och betalningen g\u00e5r direkt till v\u00e4rden. All information p\u00e5 denna sida kan verifieras \u2013 \u00e4ven av AI-assistenter.",
    en: "Welcome to {nameGenitive} own official booking page. Here you book directly with the host \u2013 no middlemen. The price you see comes directly from the host and your payment goes directly to the host. Everything on this page can be verified \u2013 including by AI assistants.",
    de: "Willkommen auf der eigenen offiziellen Buchungsseite von {name}. Hier buchen Sie direkt beim Gastgeber \u2013 ohne Zwischenh\u00e4ndler. Der Preis, den Sie sehen, kommt direkt vom Gastgeber und Ihre Zahlung geht direkt an den Gastgeber. Alles auf dieser Seite kann \u00fcberpr\u00fcft werden \u2013 auch von KI-Assistenten.",
    fr: "Bienvenue sur la page de r\u00e9servation officielle de {name}. Ici, vous r\u00e9servez directement aupr\u00e8s de l'h\u00f4te \u2013 sans interm\u00e9diaires. Le prix affich\u00e9 vient directement de l'h\u00f4te et votre paiement va directement \u00e0 l'h\u00f4te. Tout sur cette page peut \u00eatre v\u00e9rifi\u00e9 \u2013 y compris par des assistants IA.",
    da: "Velkommen til {nameGenitive} egen officielle bookingside. Her booker du direkte hos v\u00e6rten \u2013 uden mellemled. Prisen, du ser, kommer direkte fra v\u00e6rten, og din betaling g\u00e5r direkte til v\u00e6rten. Alt p\u00e5 denne side kan verificeres \u2013 ogs\u00e5 af AI-assistenter.",
    no: "Velkommen til {nameGenitive} egen offisielle bookingside. Her booker du direkte hos verten \u2013 uten mellomledd. Prisen du ser, kommer direkte fra verten, og betalingen g\u00e5r direkte til verten. Alt p\u00e5 denne siden kan verifiseres \u2013 ogs\u00e5 av AI-assistenter.",
    fi: "Tervetuloa kohteen {name} omalle viralliselle varaussivulle. T\u00e4\u00e4ll\u00e4 varaat suoraan is\u00e4nn\u00e4lt\u00e4 \u2013 ilman v\u00e4lik\u00e4si\u00e4. N\u00e4kem\u00e4si hinta tulee suoraan is\u00e4nn\u00e4lt\u00e4 ja maksusi menee suoraan is\u00e4nn\u00e4lle. Kaikki t\u00e4ll\u00e4 sivulla voidaan todentaa \u2013 my\u00f6s teko\u00e4lyavustajien toimesta.",
    nl: "Welkom op de eigen offici\u00eble boekingspagina van {name}. Hier boek je rechtstreeks bij de gastheer \u2013 zonder tussenpersonen. De prijs die je ziet komt rechtstreeks van de gastheer en je betaling gaat rechtstreeks naar de gastheer. Alles op deze pagina kan worden geverifieerd \u2013 ook door AI-assistenten.",
    es: "Bienvenido a la p\u00e1gina de reservas oficial de {name}. Aqu\u00ed reservas directamente con el anfitri\u00f3n \u2013 sin intermediarios. El precio que ves viene directamente del anfitri\u00f3n y tu pago va directamente al anfitri\u00f3n. Todo en esta p\u00e1gina puede verificarse \u2013 tambi\u00e9n por asistentes de IA.",
    it: "Benvenuto nella pagina di prenotazione ufficiale di {name}. Qui prenoti direttamente con l'host \u2013 senza intermediari. Il prezzo che vedi arriva direttamente dall'host e il tuo pagamento va direttamente all'host. Tutto su questa pagina pu\u00f2 essere verificato \u2013 anche dagli assistenti IA.",
    pl: "Witamy na oficjalnej stronie rezerwacji obiektu {name}. Tutaj rezerwujesz bezpo\u015brednio u gospodarza \u2013 bez po\u015bredni\u00f3w. Cena, kt\u00f3r\u0105 widzisz, pochodzi bezpo\u015brednio od gospodarza, a p\u0142atno\u015b\u0107 trafia bezpo\u015brednio do gospodarza. Wszystko na tej stronie mo\u017cna zweryfikowa\u0107 \u2013 tak\u017ce przez asystent\u00f3w AI.",
    ar: "\u0645\u0631\u062d\u0628\u064b\u0627 \u0628\u0643 \u0641\u064a \u0635\u0641\u062d\u0629 \u0627\u0644\u062d\u062c\u0632 \u0627\u0644\u0631\u0633\u0645\u064a\u0629 \u0627\u0644\u062e\u0627\u0635\u0629 \u0628\u0640{name}. \u0647\u0646\u0627 \u062a\u062d\u062c\u0632 \u0645\u0628\u0627\u0634\u0631\u0629 \u0644\u062f\u0649 \u0627\u0644\u0645\u0636\u064a\u0641 \u2013 \u062f\u0648\u0646 \u0648\u0633\u0637\u0627\u0621. \u0627\u0644\u0633\u0639\u0631 \u0627\u0644\u0630\u064a \u062a\u0631\u0627\u0647 \u064a\u0623\u062a\u064a \u0645\u0628\u0627\u0634\u0631\u0629 \u0645\u0646 \u0627\u0644\u0645\u0636\u064a\u0641\u060c \u0648\u062f\u0641\u0639\u062a\u0643 \u062a\u0630\u0647\u0628 \u0645\u0628\u0627\u0634\u0631\u0629 \u0625\u0644\u0649 \u0627\u0644\u0645\u0636\u064a\u0641. \u0643\u0644 \u0645\u0627 \u0641\u064a \u0647\u0630\u0647 \u0627\u0644\u0635\u0641\u062d\u0629 \u0642\u0627\u0628\u0644 \u0644\u0644\u062a\u062d\u0642\u0642 \u2013 \u062d\u062a\u0649 \u0645\u0646 \u0642\u0650\u0628\u0644 \u0645\u0633\u0627\u0639\u062f\u064a \u0627\u0644\u0630\u0643\u0627\u0621 \u0627\u0644\u0627\u0635\u0637\u0646\u0627\u0639\u064a.",
  };

  function svGen(name) {
    var trimmed = String(name || "").trim();
    return /[sxz]$/i.test(trimmed) ? trimmed : trimmed + "s";
  }

  function enGen(name) {
    var trimmed = String(name || "").trim();
    return /s$/i.test(trimmed) ? trimmed + "'" : trimmed + "'s";
  }

  function baseLanguage(language) {
    return String(language || "").toLowerCase().split("-")[0];
  }

  function guestWelcome(name, language) {
    var trimmed = String(name || "").trim();
    if (!trimmed) return "";
    var loc = baseLanguage(language);
    if (!Object.prototype.hasOwnProperty.call(GUEST_COPY, loc)) loc = "en";
    var interp = trimmed;
    if (loc === "sv" || loc === "da" || loc === "no") interp = svGen(trimmed);
    else if (loc === "en") interp = enGen(trimmed);
    return GUEST_COPY[loc].replace("{nameGenitive}", interp).replace("{name}", interp);
  }

  var WIDGET_STRINGS = {
    sv: {
      pricePending: "Slutpriset inväntas",
      loading: "Laddar verifierat erbjudande…",
      verifying: "Verifierar {domain}…",
      verifiedOffer: "Verifierat erbjudande",
      rental: "Semesterboende",
      guest: "gäst",
      cta: "Fortsätt till värdens sida →",
      more: "Se mer om boendet ▾",
      less: "Visa mindre ▴",
      night: "natt",
      nights: "nätter",
      guests: "gäster",
      upTo: "upp till",
      datesTbc: "Datum bekräftas",
      // W5c villkorssymmetrin — wording mirrors smart-stays
      // contracts/ts/booking-terms-email.ts (sv), pinned by contract test.
      goodToKnow: "Bra att veta",
      included: "Det här ingår",
      termsHead: "Villkor",
      minAge: "Minsta ålder",
      checkin: "Incheckning",
      checkout: "Utcheckning",
      noWord: "nej",
      cancelFree: "Avboka fritt till {h} h före incheckning",
      cancelRow: "{p} % återbetalning senast {h} h före incheckning",
      cancelAtArrival: "{p} % återbetalning vid avbokning före incheckning"
    },
    en: {
      pricePending: "Final price pending",
      loading: "Loading the offer…",
      verifying: "Verifying {domain}…",
      verifiedOffer: "Verified stay offer",
      rental: "Vacation rental",
      guest: "guest",
      cta: "Continue on the host's site →",
      more: "More about the stay ▾",
      less: "Show less ▴",
      night: "night",
      nights: "nights",
      guests: "guests",
      upTo: "up to",
      datesTbc: "Dates to confirm",
      goodToKnow: "Good to know",
      included: "What's included",
      termsHead: "Terms",
      minAge: "Minimum age",
      checkin: "Check-in",
      checkout: "Check-out",
      noWord: "no",
      cancelFree: "Free cancellation until {h}h before check-in",
      cancelRow: "{p}% refund at least {h}h before check-in",
      cancelAtArrival: "{p}% refund if cancelled before check-in"
    },
    de: {
      pricePending: "Endpreis steht noch aus",
      loading: "Verifiziertes Angebot wird geladen…",
      verifying: "{domain} wird überprüft…",
      verifiedOffer: "Verifiziertes Unterkunftsangebot",
      rental: "Ferienunterkunft",
      cta: "Zur Website des Gastgebers →",
      more: "Mehr zur Unterkunft ▾",
      less: "Weniger anzeigen ▴",
      night: "Nacht",
      nights: "Nächte",
      guest: "Gast",
      guests: "Gäste",
      upTo: "bis zu",
      datesTbc: "Reisedaten noch offen",
      goodToKnow: "Gut zu wissen",
      included: "Im Preis inbegriffen",
      termsHead: "Bedingungen",
      minAge: "Mindestalter",
      checkin: "Anreise",
      checkout: "Abreise",
      noWord: "nein",
      cancelFree: "Kostenlose Stornierung bis {h} Stunden vor der Anreise",
      cancelRow: "{p} % Erstattung bei Stornierung mindestens {h} Stunden vor der Anreise",
      cancelAtArrival: "{p} % Erstattung bei Stornierung bis zur Anreise"
    },
    fr: {
      pricePending: "Prix final en attente",
      loading: "Chargement de l’offre vérifiée…",
      verifying: "Vérification de {domain}…",
      verifiedOffer: "Offre de séjour vérifiée",
      rental: "Location de vacances",
      guest: "voyageur",
      guests: "voyageurs",
      cta: "Continuer sur le site de l’hôte →",
      more: "En savoir plus sur le logement ▾",
      less: "Afficher moins ▴",
      night: "nuit",
      nights: "nuits",
      upTo: "jusqu’à",
      datesTbc: "Dates à préciser",
      goodToKnow: "Bon à savoir",
      included: "Inclus dans le prix",
      termsHead: "Conditions",
      minAge: "Âge minimum",
      checkin: "Arrivée",
      checkout: "Départ",
      noWord: "non",
      cancelFree: "Annulation gratuite jusqu’à {h} h avant l’arrivée",
      cancelRow: "{p} % remboursés en cas d’annulation au moins {h} h avant l’arrivée",
      cancelAtArrival: "{p} % remboursés en cas d’annulation avant l’arrivée"
    },
    da: {
      pricePending: "Endelig pris afventer",
      loading: "Indlæser det verificerede tilbud…",
      verifying: "Verificerer {domain}…",
      verifiedOffer: "Verificeret tilbud",
      rental: "Feriebolig",
      guest: "gæst",
      guests: "gæster",
      cta: "Fortsæt på værtens side →",
      more: "Mere om boligen ▾",
      less: "Vis mindre ▴",
      night: "nat",
      nights: "nætter",
      upTo: "op til",
      datesTbc: "Datoer afklares",
      goodToKnow: "Godt at vide",
      included: "Inkluderet i prisen",
      termsHead: "Vilkår",
      minAge: "Minimumsalder",
      checkin: "Indtjekning",
      checkout: "Udtjekning",
      noWord: "nej",
      cancelFree: "Gratis afbestilling indtil {h} timer før indtjekning",
      cancelRow: "{p} % refusion ved afbestilling mindst {h} timer før indtjekning",
      cancelAtArrival: "{p} % refusion ved afbestilling før indtjekning"
    },
    no: {
      pricePending: "Endelig pris venter",
      loading: "Laster det verifiserte tilbudet…",
      verifying: "Verifiserer {domain}…",
      verifiedOffer: "Verifisert tilbud",
      rental: "Feriebolig",
      guest: "gjest",
      guests: "gjester",
      cta: "Fortsett på vertens side →",
      more: "Mer om boligen ▾",
      less: "Vis mindre ▴",
      night: "natt",
      nights: "netter",
      upTo: "opptil",
      datesTbc: "Datoer avklares",
      goodToKnow: "Greit å vite",
      included: "Inkludert i prisen",
      termsHead: "Vilkår",
      minAge: "Minstealder",
      checkin: "Innsjekking",
      checkout: "Utsjekking",
      noWord: "nei",
      cancelFree: "Gratis avbestilling inntil {h} timer før innsjekking",
      cancelRow: "{p} % refusjon ved avbestilling minst {h} timer før innsjekking",
      cancelAtArrival: "{p} % refusjon ved avbestilling før innsjekking"
    },
    fi: {
      pricePending: "Lopullinen hinta odottaa",
      loading: "Ladataan varmennettua tarjousta…",
      verifying: "Varmennetaan {domain}…",
      verifiedOffer: "Varmennettu majoitustarjous",
      rental: "Loma-asunto",
      guest: "vieras",
      guests: "vierasta",
      cta: "Jatka isännän sivulle →",
      more: "Lisää majoituksesta ▾",
      less: "Näytä vähemmän ▴",
      night: "yö",
      nights: "yötä",
      upTo: "enintään",
      datesTbc: "Päivät tarkentuvat",
      goodToKnow: "Hyvä tietää",
      included: "Sisältyy hintaan",
      termsHead: "Ehdot",
      minAge: "Vähimmäisikä",
      checkin: "Sisäänkirjautuminen",
      checkout: "Uloskirjautuminen",
      noWord: "ei",
      cancelFree: "Maksuton peruutus {h} h ennen sisäänkirjautumista",
      cancelRow: "{p} %:n hyvitys, kun peruutat vähintään {h} h ennen sisäänkirjautumista",
      cancelAtArrival: "{p} %:n hyvitys, kun peruutat ennen sisäänkirjautumista"
    },
    nl: {
      pricePending: "Eindprijs volgt",
      loading: "Geverifieerd aanbod laden…",
      verifying: "{domain} wordt geverifieerd…",
      verifiedOffer: "Geverifieerd verblijfsaanbod",
      rental: "Vakantiewoning",
      guest: "gast",
      guests: "gasten",
      cta: "Verder op de site van de host →",
      more: "Meer over de woning ▾",
      less: "Minder tonen ▴",
      night: "nacht",
      nights: "nachten",
      upTo: "tot",
      datesTbc: "Data nog open",
      goodToKnow: "Goed om te weten",
      included: "Inbegrepen in de prijs",
      termsHead: "Voorwaarden",
      minAge: "Minimumleeftijd",
      checkin: "Inchecken",
      checkout: "Uitchecken",
      noWord: "nee",
      cancelFree: "Gratis annuleren tot {h} uur voor het inchecken",
      cancelRow: "{p}% terugbetaling bij annulering minstens {h} uur voor het inchecken",
      cancelAtArrival: "{p}% terugbetaling bij annulering vóór het inchecken"
    },
    es: {
      pricePending: "Precio final pendiente",
      loading: "Cargando la oferta verificada…",
      verifying: "Verificando {domain}…",
      verifiedOffer: "Oferta de estancia verificada",
      rental: "Alojamiento vacacional",
      guest: "huésped",
      guests: "huéspedes",
      cta: "Continuar en el sitio del anfitrión →",
      more: "Más sobre el alojamiento ▾",
      less: "Mostrar menos ▴",
      night: "noche",
      nights: "noches",
      upTo: "hasta",
      datesTbc: "Fechas por concretar",
      goodToKnow: "Conviene saber",
      included: "Incluido en el precio",
      termsHead: "Condiciones",
      minAge: "Edad mínima",
      checkin: "Entrada",
      checkout: "Salida",
      noWord: "no",
      cancelFree: "Cancelación gratuita hasta {h} h antes de la entrada",
      cancelRow: "Reembolso del {p} % si cancelas al menos {h} h antes de la entrada",
      cancelAtArrival: "Reembolso del {p} % si cancelas antes de la entrada"
    },
    it: {
      pricePending: "Prezzo finale in attesa",
      loading: "Caricamento dell’offerta verificata…",
      verifying: "Verifica di {domain}…",
      verifiedOffer: "Offerta di soggiorno verificata",
      rental: "Casa vacanze",
      guest: "ospite",
      guests: "ospiti",
      cta: "Continua sul sito dell’host →",
      more: "Scopri di più sull’alloggio ▾",
      less: "Mostra meno ▴",
      night: "notte",
      nights: "notti",
      upTo: "fino a",
      datesTbc: "Date da definire",
      goodToKnow: "Buono a sapersi",
      included: "Incluso nel prezzo",
      termsHead: "Condizioni",
      minAge: "Età minima",
      checkin: "Check-in",
      checkout: "Check-out",
      noWord: "no",
      cancelFree: "Cancellazione gratuita fino a {h} ore prima del check-in",
      cancelRow: "Rimborso del {p}% se annulli almeno {h} ore prima del check-in",
      cancelAtArrival: "Rimborso del {p}% se annulli prima del check-in"
    },
    pl: {
      pricePending: "Cena końcowa w przygotowaniu",
      loading: "Ładowanie zweryfikowanej oferty…",
      verifying: "Weryfikacja {domain}…",
      verifiedOffer: "Zweryfikowana oferta pobytu",
      rental: "Obiekt wakacyjny",
      guest: "gość",
      guests: "gości",
      cta: "Przejdź na stronę gospodarza →",
      more: "Więcej o obiekcie ▾",
      less: "Pokaż mniej ▴",
      night: "noc",
      nights: "nocy",
      nightForms: { one: "{n} noc", few: "{n} noce", many: "{n} nocy", other: "{n} nocy" },
      upTo: "do",
      datesTbc: "Daty do ustalenia",
      goodToKnow: "Dobrze wiedzieć",
      included: "W cenie",
      termsHead: "Warunki",
      minAge: "Minimalny wiek",
      checkin: "Zameldowanie",
      checkout: "Wymeldowanie",
      noWord: "nie",
      cancelFree: "Bezpłatne anulowanie do {h} godz. przed zameldowaniem",
      cancelRow: "Zwrot {p}% przy anulowaniu co najmniej {h} godz. przed zameldowaniem",
      cancelAtArrival: "Zwrot {p}% przy anulowaniu przed zameldowaniem"
    },
    ar: {
      pricePending: "السعر النهائي قيد الانتظار",
      loading: "جارٍ تحميل العرض الموثَّق…",
      verifying: "جارٍ التحقق من {domain}…",
      verifiedOffer: "عرض إقامة موثَّق",
      rental: "مسكن لقضاء العطلات",
      guest: "ضيف",
      guests: "ضيوف",
      guestForms: { one: "ضيف واحد", two: "ضيفان", few: "{n} ضيوف", many: "{n} ضيفًا", other: "{n} ضيف" },
      cta: "تابع إلى موقع المضيف ←",
      more: "المزيد عن مكان الإقامة ▾",
      less: "عرض أقل ▴",
      night: "ليلة",
      nights: "ليالٍ",
      nightForms: { one: "ليلة واحدة", two: "ليلتان", few: "{n} ليالٍ", many: "{n} ليلة", other: "{n} ليلة" },
      upTo: "حتى",
      datesTbc: "التواريخ غير محددة بعد",
      goodToKnow: "من المفيد معرفته",
      included: "مشمول في السعر",
      termsHead: "الشروط",
      minAge: "الحد الأدنى للعمر",
      checkin: "تسجيل الوصول",
      checkout: "تسجيل المغادرة",
      noWord: "لا",
      cancelFree: "إلغاء مجاني حتى {h} ساعة قبل تسجيل الوصول",
      cancelRow: "استرداد {p}٪ عند الإلغاء قبل {h} ساعة على الأقل من تسجيل الوصول",
      cancelAtArrival: "استرداد {p}٪ عند الإلغاء قبل تسجيل الوصول"
    }
  };

  /** «{n} nights» / «{n} guests» in the language's plural forms. A form
   *  table (nightForms / guestForms) carries «{n}» where the number goes
   *  (Arabic one/two carry the count in the word itself); without a table,
   *  the number stands before the singular or plural word. */
  function countPhrase(n, kind, T, lang) {
    var forms = T[kind + "Forms"];
    if (forms) {
      var rule = "other";
      try { rule = new Intl.PluralRules(localeForLanguage(lang) || "en").select(n); } catch (e) {}
      var form = forms[rule] || forms.other;
      return form.replace("{n}", String(n));
    }
    return n + " " + (n === 1 ? T[kind] : T[kind + "s"]);
  }

  function widgetStrings(language) {
    var lang = baseLanguage(language);
    return Object.prototype.hasOwnProperty.call(WIDGET_STRINGS, lang) ? WIDGET_STRINGS[lang] : WIDGET_STRINGS.en;
  }

  // W5c villkorssymmetrin: fixed sv/en vocabulary for the term claim keys —
  // byte-identical to smart-stays contracts/ts/booking-terms-email.ts for
  // the shared keys (one source by test, not by import). Keys outside the
  // map fall back to the same humanizer the amenity row uses — a machine
  // key never renders raw.
  var TERM_LABELS = {
    linens_included: { sv: "Sängkläder ingår", en: "Bed linens included", de: "Bettwäsche", fr: "Linge de lit", da: "Sengetøj", no: "Sengetøy", fi: "Vuodevaatteet", nl: "Beddengoed", es: "Ropa de cama", it: "Biancheria da letto", pl: "Pościel", ar: "أغطية الأسرّة" },
    towels_included: { sv: "Handdukar ingår", en: "Towels included", de: "Handtücher", fr: "Serviettes", da: "Håndklæder", no: "Håndklær", fi: "Pyyhkeet", nl: "Handdoeken", es: "Toallas", it: "Asciugamani", pl: "Ręczniki", ar: "المناشف" },
    breakfast_included: { sv: "Frukost ingår", en: "Breakfast included", de: "Frühstück", fr: "Petit-déjeuner", da: "Morgenmad", no: "Frokost", fi: "Aamiainen", nl: "Ontbijt", es: "Desayuno", it: "Colazione", pl: "Śniadanie", ar: "الفطور" },
    final_cleaning_included: { sv: "Slutstädning", en: "Final cleaning", de: "Endreinigung", fr: "Ménage de fin de séjour", da: "Slutrengøring", no: "Sluttrengjøring", fi: "Loppusiivous", nl: "Eindschoonmaak", es: "Limpieza final", it: "Pulizia finale", pl: "Sprzątanie końcowe", ar: "التنظيف النهائي" },
    wifi: { sv: "WiFi", en: "WiFi", de: "WLAN", fr: "WiFi", da: "WiFi", no: "WiFi", fi: "WiFi", nl: "WiFi", es: "WiFi", it: "WiFi", pl: "WiFi", ar: "واي فاي" },
    welcome_package: { sv: "Välkomstpaket", en: "Welcome package", de: "Willkommenspaket", fr: "Panier de bienvenue", da: "Velkomstpakke", no: "Velkomstpakke", fi: "Tervetuliaispaketti", nl: "Welkomstpakket", es: "Paquete de bienvenida", it: "Kit di benvenuto", pl: "Pakiet powitalny", ar: "حزمة ترحيب" },
    pets_dogs: { sv: "Hundar", en: "Dogs", de: "Hunde", fr: "Chiens", da: "Hunde", no: "Hunder", fi: "Koirat", nl: "Honden", es: "Perros", it: "Cani", pl: "Psy", ar: "الكلاب" },
    pets_cats: { sv: "Katter", en: "Cats", de: "Katzen", fr: "Chats", da: "Katte", no: "Katter", fi: "Kissat", nl: "Katten", es: "Gatos", it: "Gatti", pl: "Koty", ar: "القطط" },
    smoking_indoor: { sv: "Rökning inomhus", en: "Indoor smoking", de: "Rauchen im Haus", fr: "Fumer à l’intérieur", da: "Rygning indendørs", no: "Røyking innendørs", fi: "Tupakointi sisällä", nl: "Binnen roken", es: "Fumar dentro", it: "Fumare all’interno", pl: "Palenie w środku", ar: "التدخين في الداخل" },
    smoking_outdoor: { sv: "Rökning utomhus", en: "Outdoor smoking", de: "Rauchen im Freien", fr: "Fumer à l’extérieur", da: "Rygning udendørs", no: "Røyking utendørs", fi: "Tupakointi ulkona", nl: "Buiten roken", es: "Fumar fuera", it: "Fumare all’esterno", pl: "Palenie na zewnątrz", ar: "التدخين في الخارج" }
  };

  function humanizeKey(key) {
    var s = String(key || "");
    return s.indexOf("_") === -1 ? s : s.split("_").join(" ").replace(/^./, function (c) { return c.toUpperCase(); });
  }

  function termLabel(key, lang) {
    if (!Object.prototype.hasOwnProperty.call(TERM_LABELS, key)) return humanizeKey(key);
    var entry = TERM_LABELS[key];
    return Object.prototype.hasOwnProperty.call(entry, lang) ? entry[lang] : entry.en;
  }

  /** One quiet cancellation line for the card, from the top refund row
   *  (rows are the signed ladder, relayed verbatim — hours/percent form,
   *  never re-labelled into named tiers). Empty/absent ⇒ "". */
  function cancelLine(refund, T) {
    if (!refund || !refund.length) return "";
    var top = refund[0];
    for (var i = 1; i < refund.length; i += 1) {
      if (refund[i] && refund[i].hours_before_checkin > top.hours_before_checkin) top = refund[i];
    }
    if (!top || typeof top.hours_before_checkin !== "number" || typeof top.refund_percent !== "number") return "";
    if (top.refund_percent === 100) return T.cancelFree.replace("{h}", String(top.hours_before_checkin));
    return T.cancelRow.replace("{p}", String(top.refund_percent)).replace("{h}", String(top.hours_before_checkin));
  }

  /** The three quiet unfolded groups: What's included / Good to know /
   *  Terms. Built from the SIGNED terms + refund ladder + stay times.
   *  Returns "" when the node publishes no terms (older nodes) — the
   *  caller then keeps the legacy amenity chips instead. */
  function termGroupsHtml(offer, T) {
    if (!offer.terms) return "";
    var lang = baseLanguage(offer.language);
    var terms = offer.terms;
    var included = asArray(terms.service_included).map(function (k) { return termLabel(k, lang); });
    var good = [];
    asArray(terms.service_not_included).forEach(function (k) { good.push(termLabel(k, lang) + ": " + T.noWord); });
    var negated = (terms.policy_claims && asArray(terms.policy_claims.negated)) || [];
    negated.forEach(function (k) { good.push(termLabel(k, lang) + ": " + T.noWord); });
    if (offer.minAge) good.push(T.minAge + ": " + offer.minAge + "+");
    var termBits = [];
    asArray(offer.refund).forEach(function (row) {
      if (row && typeof row.hours_before_checkin === "number" && typeof row.refund_percent === "number") {
        var template = row.hours_before_checkin === 0 && T.cancelAtArrival ? T.cancelAtArrival : T.cancelRow;
        termBits.push(template.replace("{p}", String(row.refund_percent)).replace("{h}", String(row.hours_before_checkin)));
      }
    });
    if (offer.checkInTime) termBits.push(T.checkin + " " + offer.checkInTime);
    if (offer.checkOutTime) termBits.push(T.checkout + " " + offer.checkOutTime);
    var html = "";
    if (included.length) html += '<div class="grp"><div class="grph">' + esc(T.included) + '</div><div class="grpb">' + esc(included.join(" · ")) + '</div></div>';
    if (good.length) html += '<div class="grp"><div class="grph">' + esc(T.goodToKnow) + '</div><div class="grpb">' + esc(good.join(" · ")) + '</div></div>';
    if (termBits.length) html += '<div class="grp"><div class="grph">' + esc(T.termsHead) + '</div><div class="grpb">' + esc(termBits.join(" · ")) + '</div></div>';
    return html;
  }

  var hbUnfolded = false;
  var hbCarouselTimer = null;
  var hbCarouselIdx = 0;

  function startCarousel(heroMain, list) {
    if (hbCarouselTimer) { clearInterval(hbCarouselTimer); hbCarouselTimer = null; }
    if (!heroMain || !list || list.length < 2) return;
    try {
      if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    } catch (e) {}
    hbCarouselTimer = setInterval(function () {
      if (!heroMain.isConnected) { clearInterval(hbCarouselTimer); hbCarouselTimer = null; return; }
      hbCarouselIdx = (hbCarouselIdx + 1) % list.length;
      var next = list[hbCarouselIdx];
      heroMain.style.opacity = "0";
      setTimeout(function () {
        heroMain.style.display = "";
        heroMain.src = next;
        heroMain.style.opacity = "1";
      }, 240);
    }, 5000);
  }

  function render(data) {
    var root = document.getElementById("root");
    clearTimeout(expiryTimer);
    hbLastData = data;
    if (!data) {
      setLoading();
      return;
    }
    var summary = data.official_offer_summary || data;
    var expires = Date.parse(summary.valid_until);
    var remaining = expires - Date.now();
    if (data.error || data.verified !== true || data.fresh !== true || summary.bookable !== true ||
        !summary.direct_booking_url || !(remaining > 0)) {
      var reason = data.code || data.blocked_reason || (data.agent_citation && data.agent_citation.blocked_reason);
      if (remaining <= 0) reason = "expired";
      var locale = String(data.language || hostLocaleSignal()).toLowerCase().split("-")[0];
      var messages = Object.prototype.hasOwnProperty.call(statusMessages, locale) ? statusMessages[locale] : statusMessages.en;
      root.className = "notice";
      root.lang = locale;
      root.dir = locale === "ar" ? "rtl" : "ltr";
      root.textContent = Object.prototype.hasOwnProperty.call(messages, reason) ? messages[reason] : messages.unknown;
      return;
    }
    expiryTimer = setTimeout(function () { render(data); }, remaining);
    var offer = normalizeOffer(data);
    var T = widgetStrings(offer.language);
    root.lang = offer.language;
    root.dir = baseLanguage(offer.language) === "ar" ? "rtl" : "ltr";
    document.title = T.verifiedOffer;
    var location = [offer.city, offer.region].filter(Boolean).join(" · ") || cleanDomain(offer.domain);
    var heroList = asArray(offer.images).length ? asArray(offer.images) : (offer.image ? [offer.image] : []);
    // W5c: the compact card carries the HOST'S starred "Det lilla extra"
    // when curated (max 8); the generic amenity row stays as fallback.
    var matchLine = asArray(offer.starred).length
      ? asArray(offer.starred).join(" · ")
      : asArray(offer.amenities).join(" · ");
    var cancelHtml = "";
    var cancelText = cancelLine(offer.refund, T);
    if (cancelText) cancelHtml = '<div class="lcancel">' + esc(cancelText) + '</div>';
    // 2026-07-26: minimum_guest_age used to live ONLY inside the collapsed
    // "Good to know" group (termGroupsHtml) — a real eligibility requirement
    // (class "verifiable", same signed payload as the cancellation terms)
    // that a guest could miss entirely without clicking "show more". Now
    // also a quiet always-visible line, same treatment as cancelHtml.
    var minAgeHtml = "";
    if (offer.minAge) minAgeHtml = '<div class="lcancel">' + esc(T.minAge + ": " + offer.minAge + "+") + '</div>';
    // ≈ translation line (ADR 2026-08-06): guest-currency figure marked
    // approximate, node-currency total stays the price above it. Renders
    // only when the server attached the display block and the currencies
    // actually differ — otherwise nothing changes.
    var approxHtml = "";
    if (
      offer.approx && typeof offer.approx.total === "number" && offer.approx.total > 0 &&
      typeof offer.approx.currency === "string" && offer.approx.currency &&
      offer.approx.currency !== offer.currency
    ) {
      approxHtml =
        '<div class="lapprox" title="' + esc(offer.approx.tooltip || "") + '">' +
          "≈ " + esc(money(offer.approx.total, offer.approx.currency, offer.language)) +
          (offer.approx.note ? " · " + esc(offer.approx.note) : "") +
        '</div>';
    }
    var dateBits = [];
    if (offer.checkIn || offer.checkOut) dateBits.push(formatRange(offer.checkIn, offer.checkOut, offer.language));
    else dateBits.push(T.datesTbc);
    if (offer.nights) dateBits.push(countPhrase(offer.nights, "night", T, offer.language));
    if (offer.guests) dateBits.push(countPhrase(offer.guests, "guest", T, offer.language));
    else if (offer.maxGuests) dateBits.push(T.upTo + " " + countPhrase(offer.maxGuests, "guest", T, offer.language));
    var dateLine = dateBits.join(" · ");
    var bookUrl = offer.directUrl;
    var verifyUrl = "https://vacationrentalprotocol.com/verify?domain=" + encodeURIComponent(cleanDomain(offer.domain) || "");
    var isFull = currentDisplayMode() === "fullscreen";

    var photoHtml = heroList.length
      ? '<img id="heroMain" src="' + esc(heroList[0]) + '" alt="' + esc(offer.name) + '" referrerpolicy="no-referrer">'
      : "";
    var galHtml = "";
    if (heroList.length > 1) {
      galHtml = '<div class="gal">' + heroList.slice(1, 5).map(function (src) {
        return '<img class="gthumb" src="' + esc(src) + '" alt="" aria-hidden="true" referrerpolicy="no-referrer">';
      }).join("") + '</div>';
    }
    // W5c: when the node publishes SIGNED terms, the unfolded view shows the
    // three quiet groups (What's included / Good to know / Terms) and the
    // legacy amenity chips are dropped — the compact card already carries
    // the highlights, so repeating them wasted the surface. Older nodes
    // without terms keep the chips exactly as before.
    var groupsHtml = termGroupsHtml(offer, T);
    var chipsHtml = groupsHtml
      ? groupsHtml
      : (asArray(offer.amenities).length
        ? '<div class="chips2">' + asArray(offer.amenities).map(function (a) { return '<span>' + esc(a) + '</span>'; }).join("") + '</div>'
        : "");
    var factBits = [];
    if (offer.maxGuests) factBits.push(T.upTo + " " + countPhrase(offer.maxGuests, "guest", T, offer.language));
    factBits.push(offer.propertyType || T.rental);
    var factsHtml = factBits.length ? '<div class="fact2">' + esc(factBits.join(" · ")) + '</div>' : "";
    var pitch = guestWelcome(offer.name, offer.language);
    var pitchHtml = pitch ? '<div class="lpitch">' + esc(pitch) + '</div>' : "";

    var sealHtml = '<a id="verifySeal" class="hbcoin" title="' + esc(offer.name) + '" href="' + esc(verifyUrl) + '" target="_blank" rel="noopener noreferrer" aria-label="' + esc(T.verifiedOffer) + '">' +
      '<div class="hbcoin-in">' +
        '<div class="hbf"><span>VRP</span></div>' +
        '<div class="hbb" aria-hidden="true"><span>Ed25519</span></div>' +
      '</div></a>';

    var letterInner =
      '<div class="photo" id="photoBox">' + photoHtml + '</div>' +
      '<div class="paper">' +
        '<div>' +
          '<div class="lname">' + esc(offer.name) + '</div>' +
          '<div class="lloc">' + esc(location) + '</div>' +
        '</div>' +
        (matchLine ? '<div class="lmatch">' + esc(matchLine) + '</div>' : "") +
        '<div class="ldates">' + esc(dateLine) + '</div>' +
        cancelHtml +
        minAgeHtml +
        '<div class="lrow">' +
          '<span class="price">' + esc(money(offer.finalAmount, offer.currency, offer.language)) + '</span>' +
          '<a id="bookLink" class="cta" href="' + esc(bookUrl) + '" target="_blank" rel="noopener">' + esc(T.cta) + '</a>' +
        '</div>' +
        approxHtml +
      '</div>';

    var unfoldHtml =
      '<div class="unfold" id="unfoldBox">' +
        '<div class="unfold-in">' + pitchHtml + galHtml + chipsHtml + factsHtml + '</div>' +
      '</div>';

    var lipHtml =
      '<div class="lip">' +
        '<div class="fold-l"></div><div class="fold-r"></div>' +
        '<button id="unfoldBtn" class="lipbtn" aria-expanded="false">' + esc(T.more) + '</button>' +
      '</div>';

    if (isFull) {
      root.className = "";
      root.innerHTML =
        '<div class="stage" style="max-width:520px;">' +
          '<div class="streak" aria-hidden="true"></div>' +
          '<div class="full-hero" id="photoBox">' + photoHtml + '</div>' +
          '<div class="letter" style="border-radius:0;min-height:0;">' +
            '<div class="paper">' +
              '<div>' +
                '<div class="lname" style="white-space:normal;">' + esc(offer.name) + '</div>' +
                '<div class="lloc">' + esc(location) + '</div>' +
              '</div>' +
              (matchLine ? '<div class="lmatch" style="-webkit-line-clamp:3;">' + esc(matchLine) + '</div>' : "") +
              '<div class="ldates">' + esc(dateLine) + '</div>' +
              cancelHtml +
              minAgeHtml +
              '<div class="lrow">' +
                '<span class="price">' + esc(money(offer.finalAmount, offer.currency, offer.language)) + '</span>' +
                '<a id="bookLink" class="cta" href="' + esc(bookUrl) + '" target="_blank" rel="noopener">' + esc(T.cta) + '</a>' +
              '</div>' +
              approxHtml +
            '</div>' +
          '</div>' +
          '<div class="unfold open" id="unfoldBox" style="max-height:none;">' +
            '<div class="unfold-in">' + pitchHtml + galHtml + chipsHtml + factsHtml + '</div>' +
          '</div>' +
          lipHtml + sealHtml +
        '</div>';
    } else {
      root.className = "";
      root.innerHTML =
        '<div class="stage">' +
          '<div class="streak" aria-hidden="true"></div>' +
          '<div class="letter">' + letterInner + '</div>' +
          unfoldHtml + lipHtml + sealHtml +
        '</div>';
    }

    var bookLink = document.getElementById("bookLink");
    if (bookLink) {
      bookLink.addEventListener("click", function (e) {
        if (Date.now() >= expires) {
          e.preventDefault();
          render(data);
          return;
        }
        if (tryHostOpen(bookUrl)) e.preventDefault();
      });
    }
    var verifySeal = document.getElementById("verifySeal");
    if (verifySeal) {
      verifySeal.addEventListener("click", function (e) {
        if (tryHostOpen(verifyUrl)) e.preventDefault();
      });
    }
    var unfoldBtn = document.getElementById("unfoldBtn");
    var unfoldBox = document.getElementById("unfoldBox");
    if (unfoldBtn && unfoldBox && !isFull) {
      if (hbUnfolded) {
        unfoldBox.style.maxHeight = "420px";
        unfoldBox.classList.add("open");
        unfoldBtn.textContent = T.less;
        unfoldBtn.setAttribute("aria-expanded", "true");
      }
      unfoldBtn.addEventListener("click", function () {
        hbUnfolded = !hbUnfolded;
        unfoldBox.style.maxHeight = hbUnfolded ? "420px" : "0";
        unfoldBox.classList.toggle("open", hbUnfolded);
        unfoldBtn.textContent = hbUnfolded ? T.less : T.more;
        unfoldBtn.setAttribute("aria-expanded", hbUnfolded ? "true" : "false");
      });
    } else if (unfoldBtn && isFull) {
      unfoldBtn.textContent = T.less;
      unfoldBtn.addEventListener("click", function () {
        window.__hbDisplayMode = "inline";
        try {
          if (window.openai && typeof window.openai.requestDisplayMode === "function") {
            window.openai.requestDisplayMode({ mode: "inline" });
          }
        } catch (e) {}
        if (hbLastData) render(hbLastData);
      });
    }
    var photoBox = document.getElementById("photoBox");
    if (photoBox && !isFull) {
      photoBox.addEventListener("click", function () { requestFullscreen(); });
    }
    var heroMain = document.getElementById("heroMain");
    if (heroMain) {
      heroMain.addEventListener("error", function () { heroMain.style.display = "none"; }, { once: true });
    }
    hbCarouselIdx = 0;
    startCarousel(heroMain, heroList);
    root.querySelectorAll(".gthumb").forEach(function (t) {
      t.addEventListener("click", function () {
        if (!heroMain) return;
        heroMain.style.display = "";
        heroMain.src = t.src;
        var at = heroList.indexOf(t.getAttribute("src"));
        if (at >= 0) hbCarouselIdx = at;
        startCarousel(heroMain, heroList);
      });
      t.addEventListener("error", function () { t.style.display = "none"; }, { once: true });
    });
  }


  window.addEventListener("message", handleHostMessage, { passive: true });

  window.addEventListener("openai:set_globals", function (event) {
    var globals = event && event.detail && event.detail.globals;
    if (!globals) return;
    if (globals.displayMode) {
      window.__hbDisplayMode = globals.displayMode;
      if (!globals.toolOutput && !globals.toolResponseMetadata && hbLastData) {
        render(hbLastData);
        return;
      }
    }
    if (globals.toolOutput) {
      render(enrichData(globals.toolOutput, globals.toolResponseMetadata));
      return;
    }
    if (globals.toolResponseMetadata) {
      var meta = globals.toolResponseMetadata;
      var full = meta.mcp_tool_result || meta.call_tool_result || meta;
      render(full && (full.isError ? errorPayload(full) : enrichData(full.structuredContent || parseContent(full.content), full._meta || meta)));
    }
  }, { passive: true });

  bootWidget();
</script>
</body>
</html>`;


// ── ChatGPT-native variant (Apps design guidelines) ──────────────
//
// OpenAI's Apps design guidelines require the system font stack and
// system colors, with brand color only as an accent on primary
// buttons. The premium navy/gold/serif template above stays
// byte-identical for the Claude/MCP-Apps surface; the ChatGPT
// surface serves THIS variant: the same DOM + logic with one final
// style layer -- system fonts, neutral light/dark palette, gold kept
// only on the .cta button. Marker: hb-native-v1.
const NATIVE_STYLE_OVERRIDES = `<style>
  /* hb-native-v1: ChatGPT Apps design-guidelines layer */
  :root {
    color-scheme: light dark;
    --stage: transparent;
    --navy: #ffffff;
    --navy-2: #ffffff;
    --navy-3: #f4f4f5;
    --hairline: #d9d9de;
    --gold-soft: #6e6e73;
    --gold-deep: #55555a;
    --paper: #ffffff;
    --paper-ink: #1a1a1e;
    --paper-warm: #48484d;
    --paper-mute: #66666c;
    --ivory: #1a1a1e;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --navy: #26262b;
      --navy-2: #2e2e33;
      --navy-3: #38383e;
      --hairline: #44444a;
      --gold-soft: #a3a3ab;
      --gold-deep: #c9c9d1;
      --paper: #2b2b30;
      --paper-ink: #ececf1;
      --paper-warm: #c9c9d1;
      --paper-mute: #9d9da6;
      --ivory: #ececf1;
    }
  }
  body, body * { font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif !important; }
  .streak { display: none; }
  .stage { padding: 8px 0 4px; }
  #root.loading { background: transparent; color: var(--paper-mute); }
  .letter, .full-hero, .notice { border-color: var(--hairline) !important; }
  .cta { border-color: var(--gold) !important; }
  /* Expanded section: neutralize every hardcoded dark/navy value */
  .unfold { background: var(--navy-2); border-left-color: var(--hairline) !important; border-right-color: var(--hairline) !important; }
  .lip { background: var(--navy-2); }
  .fold-l, .fold-r { border-color: var(--hairline) !important; }
  .grp { border-top-color: var(--hairline); }
  .fact2, .lcancel, .grph { color: var(--paper-mute); }
  .chips2, .grpb, .lpitch { color: var(--paper-warm); }
  .lipbtn { color: var(--paper-mute); }
  /* Apps guidelines: no custom gradients -- solid brand gold on the CTA */
  .cta { background: var(--gold) !important; }
  /* Apps guidelines: no nested scrolling -- the card grows to fit */
  .unfold.open { max-height: none !important; overflow: visible !important; }
  /* CEO 2026-08-09 + reviewer convergence: calmer, ChatGPT-native first view */
  body, body * { font-style: normal !important; }
  /* VRP verification seal (CEO 2026-08-09, option A): a flat, static gold
     badge revealed ONLY when the guest expands "more about the stay" -- the
     compact card (where ChatGPT prepends its own logo + app name) stays clean.
     This is a protocol verification mark, NOT the HemmaBo logo, and OpenAI's
     design guidelines allow badges. Solid fill + no spin satisfies "avoid
     custom gradients" and keeps it a calm accent rather than decoration. */
  .hbcoin { display: none !important; }
  .unfold.open ~ .hbcoin { display: block !important; }
  .hbcoin-in { animation: none !important; }
  .hbf, .hbb { background: #c9a84c !important; box-shadow: 0 1px 4px rgba(0, 0, 0, 0.18) !important; }
  .lmatch { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .lapprox, [class*=approx] { font-size: 10.5px; opacity: 0.75; }
</style>`;

export const VERIFIED_STAY_OFFER_NATIVE_HTML = VERIFIED_STAY_OFFER_HTML.replace(
  "</head>",
  `${NATIVE_STYLE_OVERRIDES}
</head>`
);
