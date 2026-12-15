// Unified licensing client — zero dependencies, WebCrypto Ed25519.
// Works in Electron main, Node 20+, and modern browsers (renderer/web).
// Embed ONLY the public key. Modes: full | grace | readonly | blocked | unlicensed.
const DAY = 86400000, TOKEN_KEY = "license.token", SEEN_KEY = "license.last_seen";
const b64d = s => { const b = atob(s.replace(/-/g,"+").replace(/_/g,"/") + "=".repeat((4 - s.length % 4) % 4));
  return Uint8Array.from(b, c => c.charCodeAt(0)); };

export class LicenseClient {
  constructor(cfg) { this.cfg = { offlineGraceDays: 14, fetchFn: (...a) => fetch(...a),
    now: () => new Date(), ...Object.fromEntries(Object.entries(cfg).filter(([,v]) => v !== undefined)) };
    this._key = null; }
  async _pub() { if (!this._key) this._key = await crypto.subtle.importKey("spki",
    b64d(this.cfg.publicKey), { name: "Ed25519" }, false, ["verify"]); return this._key; }
  async verify(token) { const p = String(token).split("."); if (p.length !== 2) return null;
    try { const ok = await crypto.subtle.verify({ name: "Ed25519" }, await this._pub(),
      b64d(p[1]), new TextEncoder().encode(p[0]));
      return ok ? JSON.parse(new TextDecoder().decode(b64d(p[0]))) : null; } catch { return null; } }
  async _post(path, body) { let err;
    for (const base of this.cfg.endpoints) { try {
      const r = await this.cfg.fetchFn(base.replace(/\/$/,"") + path,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error(d.error ?? "http_" + r.status), { code: d.error });
      return d; } catch (e) { err = e; if (e.code) throw e; } }
    throw err ?? new Error("network_unavailable"); }
  async _save(token) { await this.cfg.storage.set(TOKEN_KEY, token);
    const p = await this.verify(token);
    if (p?.server_time) await this._touch(new Date(p.server_time)); }
  async _touch(t) { const prev = await this.cfg.storage.get(SEEN_KEY);
    if (!prev || t > new Date(prev)) await this.cfg.storage.set(SEEN_KEY, t.toISOString()); }
  async activate(licenseKey) { const d = await this._post("/v1/activate",
      { license_key: licenseKey, product_code: this.cfg.productCode,
        device_fingerprint: this.cfg.deviceFingerprint, device_name: this.cfg.deviceName });
    if (!(await this.verify(d.token))) throw new Error("invalid_token_signature");
    await this._save(d.token); return this.state(); }
  async checkin() { const t = await this.cfg.storage.get(TOKEN_KEY);
    const p = t ? await this.verify(t) : null; if (!p) return this.state();
    try { const d = await this._post("/v1/checkin",
      { license_id: p.license_id, device_fingerprint: this.cfg.deviceFingerprint });
      await this._save(d.token); } catch { /* offline: keep last token */ }
    return this.state(); }
  async deactivate(licenseKey) { await this._post("/v1/deactivate",
    { license_key: licenseKey, device_fingerprint: this.cfg.deviceFingerprint }); }
  async state() { const empty = { mode: "unlicensed", status: "none", planType: null,
      features: [], expiresAt: null, updatesUntil: null, updatesEntitled: false,
      daysLeft: null, warning: null };
    const t = await this.cfg.storage.get(TOKEN_KEY); if (!t) return empty;
    const p = await this.verify(t);
    if (!p || p.product !== this.cfg.productCode || p.device !== this.cfg.deviceFingerprint)
      return { ...empty, warning: "بيانات الترخيص غير صالحة — تواصل مع الدعم" };
    const now = this.cfg.now(), seenRaw = await this.cfg.storage.get(SEEN_KEY);
    const seen = seenRaw ? new Date(seenRaw) : null;
    const rolled = seen && now.getTime() < seen.getTime() - DAY;
    const eff = rolled ? seen : now; if (!rolled) await this._touch(now);
    const base = { mode: "full", status: p.status, planType: p.plan_type,
      features: p.features ?? [], expiresAt: p.expires_at ?? null,
      updatesUntil: p.updates_until ?? null, updatesEntitled: !!p.updates_entitled,
      daysLeft: p.expires_at ? Math.ceil((new Date(p.expires_at) - eff) / DAY) : null,
      warning: rolled ? "ساعة الجهاز غير مضبوطة — صحّح التاريخ والوقت" : null };
    if (p.status === "suspended" || p.status === "revoked")
      return { ...base, mode: "blocked", warning: "الترخيص موقوف — تواصل مع البائع" };
    if (p.plan_type === "perpetual") return base;
    const exp = p.expires_at ? new Date(p.expires_at).getTime() : null;
    const graceUntil = p.grace_until ? new Date(p.grace_until).getTime()
      : exp !== null ? exp + this.cfg.offlineGraceDays * DAY : null;
    const ceiling = p.server_time ? new Date(p.server_time).getTime() + this.cfg.offlineGraceDays * DAY : null;
    if (exp !== null && eff.getTime() > exp)
      return graceUntil && eff.getTime() <= graceUntil
        ? { ...base, mode: "grace", warning: "انتهى الاشتراك — جدّد قبل انتهاء فترة السماح" }
        : { ...base, mode: "readonly", warning: "انتهى الاشتراك — وضع القراءة والتصدير حتى التجديد" };
    if (ceiling !== null && eff.getTime() > ceiling)
      return { ...base, mode: "readonly", warning: "يلزم الاتصال بالإنترنت مرة للتحقق من الترخيص" };
    if (base.daysLeft !== null && base.daysLeft <= 30)
      return { ...base, warning: `الاشتراك ينتهي خلال ${base.daysLeft} يوم` };
    return base; }
  hasFeature(s, f) { return s.features.includes(f) || s.features.includes("*"); }
}
export const memoryStorage = () => { const m = new Map();
  return { get: async k => m.get(k) ?? null, set: async (k, v) => void m.set(k, v) }; };
