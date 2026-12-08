// Diagnosis only (branch not for merge): read the villa's own Stripe profile id in test mode.
const key = process.env.STRIPE_TEST_SECRET_KEY || "";
const account = "acct_1UjkmIB1iPyQHmbF";
const versions = ["2026-11-18.preview", "2026-07-08.preview", "2026-09-30.preview"];
for (const v of versions) {
  for (const header of ["Stripe-Context", "Stripe-Account"]) {
    const res = await fetch("https://api.stripe.com/v2/network/business_profiles/me", {
      headers: { Authorization: `Bearer ${key}`, "Stripe-Version": v, [header]: account },
    });
    const body = await res.json().catch(() => null);
    const id = typeof body?.id === "string" ? body.id : null;
    const err = body?.error?.message ?? body?.error?.code ?? null;
    console.log(`::notice title=profile ${v} ${header}::status ${res.status} id ${id} err ${err} name ${body?.display_name ?? body?.name ?? null}`);
  }
}
