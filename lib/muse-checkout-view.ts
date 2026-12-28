/**
 * Private test checkout, no route registration or client-side code. The host of this
 * view supplies the authenticated session, fixed origin and original server-side
 * booking input on EVERY call. No tool or browser field can supply those values.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { approvePayment, declinePayment, presentPayment, type ApprovalSession } from "./muse-approval.js";
import type { MuseBookingDeps } from "./muse-booking.js";

export type CheckoutContext = {
  origin: string;
  session: ApprovalSession;
  args: Record<string, unknown>;
  deps: MuseBookingDeps;
};

type Decision = "approve" | "decline";
const idPattern = /^[A-Za-z0-9_-]{75}$/;
const maxBytes = 512;

function csrf({ session, origin }: CheckoutContext, id: string, action: Decision) {
  return createHmac("sha256", session.secret)
    .update(JSON.stringify(["checkout-form-v1", origin, session.sessionId, session.expiresAt, id, action]))
    .digest("base64url");
}

const style = `
*{box-sizing:border-box}
body{margin:0;background:#f2f5ef;color:#143731;font:1rem/1.5 system-ui,sans-serif}
main{width:min(100%,34rem);margin:auto;padding:clamp(1rem,5vw,2rem);overflow-wrap:anywhere}
header,dl{display:flex;justify-content:space-between;align-items:center;gap:.65rem;flex-wrap:wrap}
header{font-weight:750;font-size:1.2rem}
small{font-size:.875rem;background:#ffe9ad;color:#634408;padding:.25rem .7rem;border-radius:1rem}
article{margin-top:1.25rem;background:white;padding:clamp(1rem,5vw,1.7rem);border-radius:1rem;border:1px solid #d5e0dc}
h1,h2,p,ul{margin:0 0 .65rem}
h1{font-size:1.45rem;line-height:1.2}
h2{font-size:1rem}
dl{padding:.9rem 0;border-block:1px solid #d5e0dc}
dd{margin:0;font-weight:650}
strong{font-size:1.8rem;line-height:1.25}
ul{padding-left:1.2rem}
label{display:flex;gap:.65rem;align-items:flex-start;padding:1rem 0}
input{flex:none;width:1.3rem;height:1.3rem;accent-color:#105c4e;margin:.12rem 0 0}
button{color:white;background:#105c4e;border:1px solid #105c4e;border-radius:.65rem;font:inherit;font-weight:650;width:100%;padding:.85rem;cursor:pointer}
form+form button{background:white;color:#105c4e;margin-top:.65rem}
:focus-visible{outline:3px solid #aa5112;outline-offset:3px}
`;

function page(status: number, title: string, content: string) {
  const nonce = randomBytes(18).toString("base64");
  return new Response(`<!doctype html>
<html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · HemmaBo test</title><style nonce="${nonce}">${style}</style></head>
<body><main><header>HemmaBo <small>Endast test</small></header>
<p>Ingen riktig bokning eller betalning görs.</p>
<article><h1>${title}</h1>${content}</article></main></body></html>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "same-origin",
      "Content-Security-Policy": `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; style-src 'nonce-${nonce}'`,
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Permissions-Policy": "geolocation=(), camera=(), microphone=(), payment=()",
      ...(status === 405 ? { Allow: "GET, POST" } : {}),
    },
  });
}

function blocked(status = 403) {
  return page(status, "Testet kunde inte fortsätta", "<p>Kontrollera att du använder den aktuella testsidan.</p>");
}

type Preview = {
  preview_id: string;
  approval_valid_until: string;
  seller: { name: string };
  stay: { check_in: string; check_out: string; guests: number };
  total: number;
  currency: string;
  cancellation: { refund_schedule: { hours_before_checkin: number; refund_percent: number }[] };
};

// Only render the typed, validated projection from presentPayment. Never pass
// through a raw offer, error, payment result, URL, booking ID or guest token.
async function review(ctx: CheckoutContext) {
  const quote = await presentPayment(ctx.args, ctx.deps, ctx.session);
  const data = quote.structuredContent;
  if (quote.isError || data?.preview_only !== true || data.stripe_mode !== "test") return blocked(409);
  const { preview_id: id, approval_valid_until, seller, stay, total, currency, cancellation } = data as unknown as Preview;
  if (!idPattern.test(id) || !/^Host [1-9]\d{0,2}$/.test(seller.name) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(stay.check_in) || !/^\d{4}-\d{2}-\d{2}$/.test(stay.check_out) ||
      !Number.isInteger(stay.guests) || !Number.isFinite(total) || !/^[A-Z]{3}$/.test(currency)) return blocked(409);

  const price = total.toLocaleString("sv-SE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " " + currency;
  const until = new Date(approval_valid_until).toISOString().slice(0, 19).replace("T", " ");
  const tiers = cancellation.refund_schedule;
  const terms = tiers.map(({ hours_before_checkin: hours, refund_percent: percent }) => {
    if (!Number.isSafeInteger(hours) || !Number.isInteger(percent)) throw new Error("invalid schedule");
    return `<li>Minst ${hours} timmar före incheckning ger ${percent} % tillbaka.</li>`;
  });
  if (!tiers.length) terms.push("<li>Ingen återbetalning vid avbokning.</li>");
  else if (tiers.at(-1)!.hours_before_checkin > 0) terms.push("<li>Vid senare avbokning ges ingen återbetalning.</li>");

  function fields(action: Decision) {
    return `<input type="hidden" name="preview" value="${id}">
<input type="hidden" name="csrf" value="${csrf(ctx, id, action)}">`;
  }
  return page(200, "Granska testbetalningen", `
<p>Säljare och betalningsmottagare är ${seller.name}.</p>
<dl><div><dt>Incheckning</dt><dd>${stay.check_in}</dd></div>
<div><dt>Utcheckning</dt><dd>${stay.check_out}</dd></div><div><dt>Gäster</dt><dd>${stay.guests}</dd></div></dl>
<h2>Totalt inklusive skatter och avgifter</h2><p><strong>${price}</strong></p>
<p>HemmaBo tar ingen avgift. Separata belopp för skatter och övriga avgifter saknas.</p>
<h2>Avbokning</h2>${tiers.length > 1 ? "<p>Det första villkoret som stämmer gäller.</p>" : ""}<ul>${terms.join("")}</ul>
<p>Godkänn före ${until} UTC enligt testklockan.</p>
<form method="post" action="/checkout" autocomplete="off">${fields("approve")}
<label><input type="checkbox" name="consent" value="yes" required>Jag har läst villkoren och godkänner testbetalningen till ${seller.name}.</label>
<button name="decision" value="approve">Godkänn testbetalning på ${price}</button></form>
<form method="post" action="/checkout">${fields("decline")}
<button name="decision" value="decline">Avstå från testbetalning</button></form>`);
}

async function submitted(req: Request) {
  if (!/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(req.headers.get("content-type") ?? "") ||
      req.headers.has("content-encoding") || Number(req.headers.get("content-length")) > maxBytes || !req.body) return;
  const reader = req.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.length > maxBytes) {
      await reader.cancel();
      return;
    }
    bytes.set(value, length);
    length += value.length;
  }
  const input = new URLSearchParams(new TextDecoder().decode(bytes.subarray(0, length)));
  const action = input.get("decision");
  const id = input.get("preview");
  const proof = input.get("csrf");
  if ((action !== "approve" && action !== "decline") || !id || !idPattern.test(id) ||
      !proof || !/^[A-Za-z0-9_-]{43}$/.test(proof)) return;
  // All required fields must occur exactly once. No other fields (including booking input).
  if (action === "approve" ? input.size !== 4 || input.get("consent") !== "yes" : input.size !== 3) return;
  return { action, id, proof } as const;
}

export async function checkoutView(req: Request, ctx: CheckoutContext): Promise<Response> {
  const { origin, args, deps, session } = ctx;
  const current = () => Number.isSafeInteger(session.expiresAt) &&
    (deps.now?.() ?? new Date()).getTime() < session.expiresAt;
  try {
    const url = new URL(req.url);
    const site = req.headers.get("sec-fetch-site");
    if (req.url !== origin + "/checkout" || url.origin !== origin ||
        !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
        (site !== null && site !== "none" && site !== "same-origin") ||
        (req.headers.has("origin") && req.headers.get("origin") !== origin) ||
        !/^(sk|rk)_test_/.test(deps.stripeKey) || !current()) return blocked();
    if (req.method === "GET") return await review(ctx);
    if (req.method !== "POST") return blocked(405);
    if (req.headers.get("origin") !== origin) return blocked();

    const form = await submitted(req);
    if (!form) return blocked(400);
    if (!current() || !timingSafeEqual(Buffer.from(form.proof), Buffer.from(csrf(ctx, form.id, form.action)))) return blocked();
    if (form.action === "decline") {
      return await declinePayment(args, deps, session, form.id)
        ? page(200, "Du avstod från testbetalningen", "<p>Det här erbjudandet är stängt.</p>")
        : blocked(409);
    }
    const result = await approvePayment(args, deps, session, form.id);
    if (!result.isError && result.structuredContent?.stripe_mode === "test") {
      if (result.structuredContent.status === "confirmed") {
        return page(200, "Testbokningen är bekräftad", "<p>Testbetalningen lyckades.</p>");
      }
      if (result.structuredContent.status === "pending") {
        return page(202, "Testbetalningen behandlas",
          "<p>Testbokningen väntar på besked. Gör ingen ny betalning medan kontrollen pågår.</p>");
      }
    }
  } catch {
    // Surface neither credentials nor the upstream exception. A write may have succeeded.
    if (req.method !== "POST") return blocked(503);
  }
  return page(409, "Testbokningen kunde inte verifieras",
    "<p>Erbjudandet kan ha ändrats eller gått ut. Kontrollera bokningsstatus innan du försöker igen.</p>");
}
