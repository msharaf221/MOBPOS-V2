// Arabic RTL license screen — drop into the app's UI. Props: state (from
// LicenseClient.state()), onActivate(key)->Promise, onRecheck()->Promise, onExport().
import React, { useState } from "react";
export default function LicenseScreen({ state, onActivate, onRecheck, onExport, productName = "البرنامج" }) {
  const [key, setKey] = useState(""); const [err, setErr] = useState(""); const [busy, setBusy] = useState(false);
  const submit = async () => { setBusy(true); setErr("");
    try { await onActivate(key.trim()); }
    catch (e) { setErr({ invalid_key: "المفتاح غير صحيح — راجع الحروف وحاول تاني",
      seat_limit: "المفتاح مفعّل على عدد الأجهزة المسموح — حرّر جهاز أو تواصل مع البائع",
      suspended: "الترخيص موقوف — تواصل مع البائع", revoked: "الترخيص ملغي — تواصل مع البائع",
      wrong_product: "المفتاح ده لمنتج تاني" }[e.code] || "تعذّر الاتصال — تأكد من الإنترنت وحاول تاني"); }
    setBusy(false); };
  const titles = { unlicensed: `تفعيل ${productName}`, blocked: "الترخيص موقوف",
    readonly: "وضع القراءة والتصدير", grace: "فترة سماح" };
  return (<div dir="rtl" style={{ maxWidth: 460, margin: "10vh auto", padding: 24, fontFamily: "inherit" }}>
    <h2>{titles[state.mode] || "الترخيص"}</h2>
    {state.warning && <p role="alert">{state.warning}</p>}
    {state.expiresAt && <p>ينتهي الاشتراك: {new Date(state.expiresAt).toLocaleDateString("ar-EG")}</p>}
    {state.mode === "unlicensed" && (<>
      <label>مفتاح الترخيص<input value={key} onChange={e => setKey(e.target.value)}
        placeholder="XXXX-XXXX-XXXX-XXXX-XXXX" dir="ltr" style={{ display: "block", width: "100%", padding: 10 }} /></label>
      {err && <p role="alert">{err}</p>}
      <button disabled={busy || key.length < 10} onClick={submit}>{busy ? "جاري التفعيل…" : "تفعيل"}</button>
      <p>التفعيل محتاج إنترنت مرة واحدة بس، وبعدها البرنامج بيشتغل أوفلاين.</p></>)}
    {state.mode !== "unlicensed" && <button onClick={onRecheck}>تحقق مرة أخرى</button>}
    {(state.mode === "blocked" || state.mode === "readonly") &&
      <button onClick={onExport}>تصدير البيانات</button>}
  </div>);
}
