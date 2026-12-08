// Diagnosis only (branch not for merge): find profile ids on the public Stripe profile pages.
for (const handle of ["u_connect_b50a15adfc7c45fdd2b9", "u_connect_aeacca0963dbe57aa56e"]) {
  for (const url of [`https://profile.stripe.com/@${handle}`, `https://stripe.com/profile/@${handle}`]) {
    try {
      const res = await fetch(url, { redirect: "follow" });
      const text = await res.text();
      const ids = [...new Set(text.match(/profile_[A-Za-z0-9_]{10,}/g) ?? [])];
      console.log(`::notice title=${handle}::${url} -> ${res.status} final ${res.url} len ${text.length} ids ${ids.join(",") || "none"}`);
    } catch (e) {
      console.log(`::notice title=${handle}::${url} -> error ${e.message}`);
    }
  }
}
