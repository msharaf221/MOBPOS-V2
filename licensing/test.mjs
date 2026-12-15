// Local token-logic test: in-memory Ed25519 keys only, mock server. No real secrets, no network.
import { LicenseClient, memoryStorage } from "./license-client.mjs";
import { PRODUCT_CODE } from "./config.mjs";
const b64e = b => Buffer.from(b).toString("base64url");
const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const pub = b64e(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
const DAY = 86400000, now = Date.now();
async function token(over = {}) {
  const p = { license_id: "lic_test", product: PRODUCT_CODE, device: "dev1", status: "active",
    plan_type: "subscription", features: ["cafe"], seats: 1,
    expires_at: new Date(now + 90 * DAY).toISOString(), updates_until: null,
    updates_entitled: true, grace_until: null, server_time: new Date(now).toISOString(), ...over };
  const body = b64e(new TextEncoder().encode(JSON.stringify(p)));
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(body));
  return `${body}.${b64e(new Uint8Array(sig))}`;
}
let serverToken = await token();
const fetchFn = async (url) => ({ ok: true, json: async () => ({ token: serverToken }) });
const mk = (storage = memoryStorage(), nowFn) => new LicenseClient({ endpoints: ["https://example.invalid"],
  productCode: PRODUCT_CODE, publicKey: pub, deviceFingerprint: "dev1", storage, fetchFn, now: nowFn });
let pass = 0; const eq = (name, got, want) => { if (got !== want) throw new Error(`${name}: got ${got} want ${want}`); pass++; console.log("ok", name); };

const c = mk(); eq("unlicensed before activation", (await c.state()).mode, "unlicensed");
eq("activate -> full", (await c.activate("XXXX-XXXX-XXXX-XXXX-XXXX")).mode, "full");
eq("feature gate", c.hasFeature(await c.state(), "cafe"), true);
// tampered token rejected
const st = memoryStorage(); const good = await token();
await st.set("license.token", good.slice(0, -2) + "AA");
eq("tampered signature -> unlicensed", (await mk(st).state()).mode, "unlicensed");
// expiry -> grace -> readonly (evaluate with shifted clock, server_time fresh enough via grace_until)
serverToken = await token({ expires_at: new Date(now - DAY).toISOString(),
  grace_until: new Date(now + 13 * DAY).toISOString() });
eq("expired within grace", (await c.checkin()).mode, "grace");
serverToken = await token({ expires_at: new Date(now - 30 * DAY).toISOString(),
  grace_until: new Date(now - 16 * DAY).toISOString() });
eq("expired past grace -> readonly", (await c.checkin()).mode, "readonly");
// suspension propagates via check-in; perpetual never expires
serverToken = await token({ status: "suspended" });
eq("suspended -> blocked", (await c.checkin()).mode, "blocked");
serverToken = await token({ plan_type: "perpetual", expires_at: null, updates_until: new Date(now - DAY).toISOString(), updates_entitled: false });
const perp = await c.checkin(); eq("perpetual stays full", perp.mode, "full");
eq("perpetual updates gated separately", perp.updatesEntitled, false);
// offline ceiling: last server contact 20 days ago, subscription still valid -> readonly
const st2 = memoryStorage(); await st2.set("license.token", await token({ server_time: new Date(now - 20 * DAY).toISOString() }));
eq("offline >14d -> readonly", (await mk(st2).state()).mode, "readonly");
// clock rollback does not extend: token expired, clock set back 60d, last_seen = now
const st3 = memoryStorage();
await st3.set("license.token", await token({ expires_at: new Date(now - 30 * DAY).toISOString(), grace_until: new Date(now - 16 * DAY).toISOString() }));
await st3.set("license.last_seen", new Date(now).toISOString());
eq("clock rollback -> still readonly", (await mk(st3, () => new Date(now - 60 * DAY)).state()).mode, "readonly");
// wrong product/device rejected
const st4 = memoryStorage(); await st4.set("license.token", await token({ device: "other" }));
eq("wrong device -> unlicensed", (await mk(st4).state()).mode, "unlicensed");
console.log(`\n${pass}/${pass} passed (${PRODUCT_CODE})`);
