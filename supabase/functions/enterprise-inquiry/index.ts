// enterprise-inquiry: receives the Enterprise form on the Steadwell for Property Managers site and emails it to hello@trysteadwell.app.
// Public (no sign-in), so it defends itself: origin allow-list, field limits, a hidden honeypot field, a minimum fill time and a
// per-address rate limit. It stores nothing; the email is the record. Deployed twice: first as enterprise-inquiry-test (its emails
// are marked [TEST]), then as enterprise-inquiry.
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const FROM = "Steadwell <hello@trysteadwell.app>";
const TO = "hello@trysteadwell.app";

const ORIGINS = new Set([
  "https://pm.trysteadwell.app",
  "https://steadwell-manager.vercel.app",
  "http://localhost:5173",
  "http://127.0.0.1:4181",
]);
const originOk = (o: string | null) => !!o && (ORIGINS.has(o) || /^https:\/\/steadwell-manager(-[a-z0-9-]+)?\.vercel\.app$/.test(o));

const SIZES = ["Under 500", "500 to 1,000", "1,000 to 2,500", "2,500 to 5,000", "More than 5,000"];
const USERS = ["Under 25", "25 to 100", "100 to 500", "More than 500"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const hits = new Map<string, number[]>(); // best effort: one instance's memory, which is enough to blunt a burst
function limited(ip: string): boolean {
  const now = Date.now();
  const list = (hits.get(ip) ?? []).filter((t) => now - t < 3600_000);
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 2000) hits.clear();
  return list.length > 5;
}

const clean = (v: unknown, max: number) => String(v ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, max);
const oneLine = (v: unknown, max: number) => clean(v, max).replace(/\s+/g, " ");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function cors(origin: string | null): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": originOk(origin) ? origin! : "https://pm.trysteadwell.app",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
const reply = (status: number, body: unknown, origin: string | null) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(origin), "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(origin) });
  if (req.method !== "POST") return reply(405, { ok: false, error: "POST only" }, origin);
  if (!originOk(origin)) return reply(403, { ok: false, error: "Not allowed from this site" }, origin);
  if (!RESEND_API_KEY) { console.error("RESEND_API_KEY is not set"); return reply(500, { ok: false }, origin); }

  const raw = await req.text();
  if (raw.length > 20_000) return reply(413, { ok: false, error: "Too large" }, origin);
  let b: Record<string, unknown>;
  try { b = JSON.parse(raw); } catch { return reply(400, { ok: false, error: "Bad request" }, origin); }
  if (!b || typeof b !== "object") return reply(400, { ok: false, error: "Bad request" }, origin);

  // A person never fills the hidden field, and never finishes this form in under four seconds. Answer as if it worked so a bot learns nothing.
  if (clean(b.website, 200) !== "" || Number(b.elapsed) < 4000) return reply(200, { ok: true }, origin);

  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
  if (limited(ip)) return reply(429, { ok: false, error: "Too many requests. Email hello@trysteadwell.app instead." }, origin);

  const name = oneLine(b.name, 120);
  const email = oneLine(b.email, 200);
  const company = oneLine(b.company, 160);
  const role = oneLine(b.role, 120);
  const size = oneLine(b.size, 40);
  const when = oneLine(b.when, 60);
  const buying = oneLine(b.buying, 60);
  const system = oneLine(b.system, 200);
  const needs = clean(b.needs, 3000);
  const users = oneLine(b.users, 40);
  const connect = oneLine(b.connect, 300);
  const wants = (Array.isArray(b.wants) ? b.wants : []).slice(0, 20).map((k) => oneLine(k, 100)).filter(Boolean);
  const kinds = (Array.isArray(b.kinds) ? b.kinds : []).slice(0, 20).map((k) => oneLine(k, 60)).filter(Boolean);

  const fields: Record<string, string> = {};
  if (!name) fields.name = "Enter your name.";
  if (!EMAIL_RE.test(email)) fields.email = "Enter a work email address we can reply to.";
  if (!company) fields.company = "Enter your company or organization.";
  if (!SIZES.includes(size)) fields.size = "Choose roughly how many properties you manage.";
  if (Object.keys(fields).length) return reply(400, { ok: false, fields }, origin);

  const test = new URL(req.url).pathname.includes("-test");
  const rows: [string, string][] = [
    ["Name", name], ["Work email", email], ["Company", company], ["Role", role || "(not given)"],
    ["Properties", size], ["Wants to start", when || "(not given)"], ["Kinds of places", kinds.join(", ") || "(none chosen)"], ["People who would sign in", USERS.includes(users) ? users : "(not given)"],
    ["Needs it to do", wants.join("; ") || "(none ticked)"], ["Systems to connect", connect || "(not given)"],
    ["How they would pay", buying || "(not given)"], ["Uses today", system || "(not given)"],
  ];
  const text = rows.map(([k, v]) => `${k}: ${v}`).join("\n") + `\n\nAnything else:\n${needs || "(nothing written)"}\n\nSent from the Enterprise form on the Steadwell for Property Managers site. Reply to this email to answer them.`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#1b2b24;line-height:1.5"><h2 style="margin:0 0 12px">New Enterprise inquiry</h2><table cellpadding="6" style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="color:#5b6b63;vertical-align:top;white-space:nowrap">${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</table><p style="margin:16px 0 4px;color:#5b6b63">Anything else</p><p style="margin:0;white-space:pre-wrap">${esc(needs) || "(nothing written)"}</p><p style="margin-top:20px;color:#5b6b63;font-size:13px">Sent from the Enterprise form on the Steadwell for Property Managers site. Reply to this email to answer them.</p></div>`;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: FROM, to: [TO], reply_to: email,
      subject: `${test ? "[TEST] " : ""}Enterprise inquiry: ${company} (${size} properties)`,
      html, text,
    }),
  });
  if (!res.ok) { console.error("Resend status", res.status, (await res.text()).slice(0, 300)); return reply(502, { ok: false, error: "Email did not send" }, origin); }
  return reply(200, { ok: true }, origin);
});
