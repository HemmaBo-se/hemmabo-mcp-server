// Run from the repository root with Node 22 and the locked dev dependencies.
// node scripts/build-standard-webhook.mjs /path/to/NEW-empty-app
import { createHash } from "node:crypto";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const scripts = dirname(fileURLToPath(import.meta.url));
const root = process.cwd();
const esbuild = createRequire(join(root, "package.json"))("esbuild");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
// Re-pin deliberately in review after source changes. Never accept a runtime override.
const approved = {
  "api/stripe-webhook.ts": "2049fdc2fa247db07a2547be93366989e8bdb61cd2be359dd23d1f12c338cfa0",
  "lib/muse-booking.ts": "9ad8607bedddabaf64a1ff38d3ce19659fec868bda0545c47fa3a956fd389c41",
  "scripts/muse-test-run.mjs": "136e8dd7ec6ea8c9a1ffd3b44f57fc45afbee8dbfff28ac508b19a03a24ef07e",
};

const ledger = `
import { AsyncLocalStorage } from "node:async_hooks";
export const scope = new AsyncLocalStorage();
export function museBookingDeps() {
  const state = scope.getStore();
  if (!state) throw Error();
  return {
    stripeKey: __isolated.STRIPE_SECRET_KEY,
    db: { from(table) {
      if (table !== "bookings") throw Error();
      return { select() {
        let payment = false, source = false;
        return {
          eq(field, value) {
            if (field === "source" && value === "muse") source = true;
            else if (["stripe_payment_intent_id", "id", "refund_outcome->>payment_intent_id"].includes(field)) payment = true;
            else throw Error();
            return this;
          },
          async maybeSingle() {
            if (!payment || !source || ++state.reads > 3) throw Error();
            return { data: null, error: null };
          }
        };
      } };
    } },
    fetch: __forbidden, afterConfirmed: __forbidden,
  };
}
`;
// Only a mode marker is passed to the actual handler. No API credentials, database
// credentials or signing material are embedded in this module.
const banner = `
export const config = { api: { bodyParser: false } };
const __forbidden = () => { throw Error("isolated"); };
const __isolated = Object.freeze({
  STRIPE_SECRET_KEY: "rk_test_.",
  get STRIPE_CONNECT_WEBHOOK_SECRET() { return process.env.STRIPE_CONNECT_WEBHOOK_SECRET; }
});
`;
export async function buildReceiver() {
  const sources = {};
  for (const [file, pin] of Object.entries(approved)) {
    const bytes = readFileSync(join(root, file));
    assert.equal(sha(bytes), pin, "Review and pin changed source " + file);
    sources[file] = bytes.toString("utf8");
  }
  const account = sources["scripts/muse-test-run.mjs"].match(/const standardTransportHash = "([a-f0-9]{64})";/)?.[1];
  assert.ok(account);
  const compiled = await esbuild.build({
    entryPoints: [join(scripts, "standard-webhook-entry.mjs")], bundle: true, write: false, metafile: true,
    platform: "node", target: "node22", format: "esm", minify: true, keepNames: true, legalComments: "none",
    treeShaking: true, drop: ["console"], banner: { js: banner },
    define: { STANDARD_PIN: JSON.stringify(account), "process.env": "__isolated", fetch: "__forbidden" },
    plugins: [{ name: "test-boundary", setup(build) {
      build.onResolve({ filter: /^#standard-handler$/ }, () => ({ path: join(root, "api/stripe-webhook.ts") }));
      build.onResolve({ filter: /^(#empty-ledger|\.\/mcp\.js)$/ }, () => ({ path: "ledger", namespace: "isolated" }));
      build.onResolve({ filter: /^(@supabase\/supabase-js|\.\.\/lib\/muse-alerts\.js)$/ },
        () => ({ path: "disabled", namespace: "isolated" }));
      build.onLoad({ filter: /.*/, namespace: "isolated" }, ({ path }) => ({ contents: path === "ledger" ? ledger :
        "export const createClient = __forbidden; export async function notifyPaymentOps() {return false;}" }));
      build.onLoad({ filter: /\/(stripe-webhook|muse-booking)\.ts$/ }, ({ path }) => {
        const name = Object.keys(sources).find(file => join(root, file) === path);
        assert.ok(name);
        return { contents: sources[name], loader: "ts" };
      });
    } }],
  });
  const js = compiled.outputFiles[0].text;
  const output = Object.values(compiled.metafile.outputs)[0];
  for (const file of ["api/stripe-webhook.ts", "lib/muse-booking.ts", "isolated:ledger"]) assert.ok(output.inputs[file]?.bytesInOutput);
  for (const name of ["verifyStripeSignature", "handler", "settleFromEvent", "museBookingDeps"]) assert.ok(js.includes('"' + name + '"'), name);
  assert.ok(output.imports.every(dep => /^(?:node:)?(?:crypto|async_hooks|console|process)$/.test(dep.path)));
  assert.doesNotMatch(js, /whsec_[A-Za-z0-9]{12}|sk_(?:live|test)_[a-zA-Z0-9]{12}|\b[A-Za-z0-9_]+@example\.test/);
  assert.ok(Buffer.byteLength(js) < 100000);
  return { js, account };
}

export async function buildProof() {
  const built = await esbuild.build({
    entryPoints: [join(scripts, "standard-proof-entry.mjs")], bundle: true, write: false,
    platform: "node", target: "node22", format: "esm", minify: true, legalComments: "none", metafile: true,
  });
  const result = built.outputFiles[0].text;
  assert.ok(Object.values(built.metafile.outputs)[0].imports.every(dep => /^node:(crypto|process)$/.test(dep.path)));
  assert.doesNotMatch(result, /STRIPE_|SERVICE_ROLE|whsec_/);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.ok(process.argv.length === 3 && process.argv[2]);
  const dir = resolve(process.argv[2]);
  const { js } = await buildReceiver();
  const proof = await buildProof();
  const check = (await esbuild.build({
    entryPoints: [join(scripts, "standard-db/preflight.mjs")], bundle: true, write: false,
    platform: "node", target: "node22", format: "esm", minify: true, legalComments: "none",
  })).outputFiles[0].text;
  mkdirSync(dir);
  mkdirSync(join(dir, "api"));
  writeFileSync(join(dir, "preflight.mjs"), check, { flag: "wx" });
  writeFileSync(join(dir, "api/stripe-webhook.js"), js, { flag: "wx" });
  writeFileSync(join(dir, "api/standard-proof.js"), proof, { flag: "wx" });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true, type: "module", engines: { node: "22.x" } }) + "\n", { flag: "wx" });
  writeFileSync(join(dir, "vercel.json"), JSON.stringify({ buildCommand: "node preflight.mjs", outputDirectory: "public", functions: { "api/stripe-webhook.js": { maxDuration: 15 }, "api/standard-proof.js": { maxDuration: 10 } } }) + "\n", { flag: "wx" });
  console.log(sha(js), Buffer.byteLength(js), sha(proof), Buffer.byteLength(proof));
}
