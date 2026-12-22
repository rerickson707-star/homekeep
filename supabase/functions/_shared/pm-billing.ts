// Shared billing code for Steadwell for Property Managers (used by org-billing, org-stripe-webhook and org-billing-sweep).
// Deployed together with those functions. It never touches the homeowner Stripe account: it uses its own key, STRIPE_PM_SECRET_KEY.
// Prices are found by lookup_key, so no price ids are stored anywhere.

export const STRIPE_VERSION = "2025-03-31.basil";
export type Row = Record<string, any>;
export const env = (k: string) => Deno.env.get(k) ?? "";
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ─── the price rules (must match src/site/plans.js; a test compares them) ─────────────────────────────────────────
export type PlanKey = "starter" | "professional";
export type Interval = "month" | "year";
export const PLAN_DEFS: Record<PlanKey, { name: string; base: number; included: number; cap: number; rank: number }> = {
  starter: { name: "Starter", base: 39, included: 10, cap: 25, rank: 1 },
  professional: { name: "Professional", base: 119, included: 40, cap: 500, rank: 2 },
};
export const isPlan = (v: unknown): v is PlanKey => v === "starter" || v === "professional";
export const isInterval = (v: unknown): v is Interval => v === "month" || v === "year";
export const priceKey = (plan: PlanKey, kind: "base" | "extra", interval: Interval) => `pm_${plan}_${kind}_${interval}`;
export const ALL_KEYS: string[] = (["starter", "professional"] as PlanKey[]).flatMap((p) =>
  (["base", "extra"] as const).flatMap((k) => (["month", "year"] as Interval[]).map((i) => priceKey(p, k, i))));
const KEY_RE = /^pm_(starter|professional)_(base|extra)_(month|year)$/;

/** How many properties above the included number are billed (never more than the plan can hold). */
export function extraQty(plan: PlanKey, billed: number): number {
  const d = PLAN_DEFS[plan];
  return Math.max(0, Math.min(Math.max(0, Math.floor(billed)), d.cap) - d.included);
}
export function monthlyTotal(plan: PlanKey, billed: number): number {
  const d = PLAN_DEFS[plan], e = extraQty(plan, billed);
  if (plan === "starter") return d.base + 5 * e;
  return d.base + 3 * Math.min(e, 60) + 2 * Math.max(0, e - 60);
}
export const amountFor = (plan: PlanKey, interval: Interval, billed: number) => monthlyTotal(plan, billed) * (interval === "year" ? 10 : 1);
export const fits = (plan: PlanKey, billed: number) => billed <= PLAN_DEFS[plan].cap;
export function overCapMessage(plan: PlanKey, billed: number): string {
  return plan === "starter"
    ? `Starter covers up to 25 properties and you have ${billed}. Choose Professional.`
    : `Professional covers up to 500 properties and you have ${billed}. Contact us about Enterprise.`;
}

// ─── Stripe, over fetch ──────────────────────────────────────────────────────────────────────────────────────────
export class StripeError extends Error {
  status: number; code: string; type: string;
  constructor(status: number, code: string, type: string, message: string) { super(message); this.status = status; this.code = code; this.type = type; }
}
export function encode(params: Row, prefix = "", out: string[] = []): string[] {
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((x, i) => (x !== null && typeof x === "object") ? encode(x, `${key}[${i}]`, out) : out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(x))}`));
    else if (typeof v === "object") encode(v as Row, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out;
}
export type Stripe = { call: (method: string, path: string, params?: Row, idem?: string) => Promise<any>; prices: () => Promise<{ byKey: Record<string, Row>; byId: Record<string, string> }> };
export function stripeClient(secret: string, fetchFn: typeof fetch = fetch): Stripe {
  let cache: { byKey: Record<string, Row>; byId: Record<string, string> } | null = null;
  const call = async (method: string, path: string, params: Row = {}, idem?: string) => {
    const body = encode(params).join("&");
    const url = "https://api.stripe.com" + path + (method === "GET" && body ? `?${body}` : "");
    const headers: Record<string, string> = { Authorization: `Bearer ${secret}`, "Stripe-Version": STRIPE_VERSION };
    if (method !== "GET") headers["Content-Type"] = "application/x-www-form-urlencoded";
    if (idem) headers["Idempotency-Key"] = idem;
    const res = await fetchFn(url, { method, headers, body: method === "GET" ? undefined : body });
    let data: any = null;
    try { data = await res.json(); } catch { /* not json */ }
    if (!res.ok) {
      const e = data?.error || {};
      throw new StripeError(res.status, String(e.code || e.decline_code || ""), String(e.type || ""), String(e.message || `Stripe returned ${res.status}`));
    }
    return data;
  };
  const prices = async () => {
    if (cache) return cache;
    const r = await call("GET", "/v1/prices", { active: true, limit: 20, lookup_keys: ALL_KEYS });
    const byKey: Record<string, Row> = {}, byId: Record<string, string> = {};
    for (const p of r.data || []) if (p.lookup_key) { byKey[p.lookup_key] = p; byId[p.id] = p.lookup_key; }
    const missing = ALL_KEYS.filter((k) => !byKey[k]);
    if (missing.length) throw new StripeError(500, "prices_missing", "setup", `Stripe prices are not set up (${missing.length} missing). Run the Stripe setup script.`);
    cache = { byKey, byId };
    return cache;
  };
  return { call, prices };
}

/** What the person is told when Stripe refuses something. Never the raw Stripe text for card problems. */
export function plainStripe(e: unknown): string {
  if (e instanceof StripeError) {
    if (e.code === "card_declined" || e.type === "card_error") return "The card was declined. Try another card in the billing portal.";
    if (e.code === "prices_missing") return "Billing is not fully set up yet. Please contact support.";
    if (e.code === "resource_missing") return "That billing record could not be found. Refresh and try again.";
  }
  return "The billing service could not finish that. Try again in a moment.";
}

// ─── reading a Stripe subscription ───────────────────────────────────────────────────────────────────────────────
export type Parsed = {
  plan: PlanKey | null; interval: Interval | null; extra: number;
  baseItem: Row | null; extraItem: Row | null; periodEnd: number | null;
};
export function parseItems(items: Row[], byId: Record<string, string>): Parsed {
  const out: Parsed = { plan: null, interval: null, extra: 0, baseItem: null, extraItem: null, periodEnd: null };
  for (const it of items || []) {
    const pid = typeof it.price === "string" ? it.price : it.price?.id;
    const key = (typeof it.price === "object" && it.price?.lookup_key) || byId[pid];
    const m = key ? KEY_RE.exec(key) : null;
    if (!m) continue;
    out.plan = m[1] as PlanKey; out.interval = m[3] as Interval;
    if (m[2] === "base") out.baseItem = it; else { out.extraItem = it; out.extra = Number(it.quantity) || 0; }
    const end = Number(it.current_period_end);
    if (end && (!out.periodEnd || end > out.periodEnd)) out.periodEnd = end;
  }
  return out;
}
const iso = (sec: number | null | undefined) => sec ? new Date(sec * 1000).toISOString() : null;

export async function getSubscription(s: Stripe, id: string): Promise<Row> {
  return await s.call("GET", `/v1/subscriptions/${id}`, { expand: ["schedule"] });
}

/** The pending change held in a schedule: what the account becomes when the current phase ends. */
export function pendingFrom(sch: Row | null | undefined, byId: Record<string, string>): { plan: PlanKey; interval: Interval; at: number } | null {
  if (!sch || typeof sch !== "object" || !Array.isArray(sch.phases) || sch.phases.length < 2) return null;
  if (sch.status && sch.status !== "active" && sch.status !== "not_started") return null;
  const cur = Number(sch.current_phase?.end_date) || 0;
  const next = sch.phases.find((p: Row) => Number(p.start_date) >= cur && Number(p.start_date) > 0 && p !== sch.phases[0]) || sch.phases[1];
  const parsed = parseItems(next.items || [], byId);
  if (!parsed.plan || !parsed.interval) return null;
  return { plan: parsed.plan, interval: parsed.interval, at: Number(next.start_date) };
}

export function mapStatus(s: string): string | null {
  switch (s) {
    case "trialing": return "trialing";
    case "active": return "active";
    case "past_due": return "past_due";
    case "unpaid": case "canceled": case "incomplete_expired": case "paused": return "read_only";
    default: return null; // "incomplete": a payment is still pending, so nothing changes
  }
}

/** Writes what Stripe says about a subscription into the database. Safe to run any number of times, in any order. */
export async function applySubscription(db: any, s: Stripe, orgId: string, sub: Row, now: Date = new Date()): Promise<Row> {
  const { byId } = await s.prices();
  const { data: ctx } = await db.rpc("org_billing_context", { p_org: orgId, p_user: null });
  const cur: Row = ctx?.billing || {};
  const parsed = parseItems(sub.items?.data || [], byId);
  const status = mapStatus(String(sub.status));
  const p: Row = {
    stripe_customer_id: typeof sub.customer === "string" ? sub.customer : sub.customer?.id,
    cancel_at_period_end: !!sub.cancel_at_period_end,
  };
  if (status === "read_only" && (sub.status === "canceled" || sub.status === "incomplete_expired")) {
    // A finished subscription: keep the plan name for display, drop the live subscription.
    p.stripe_subscription_id = null; p.cancel_at_period_end = false; p.pending_plan = null; p.pending_interval = null; p.pending_at = null; p.extra_billed = 0;
  } else {
    p.stripe_subscription_id = sub.id;
    if (parsed.plan) p.plan = parsed.plan;
    if (parsed.interval) p.billing_interval = parsed.interval;
    p.extra_billed = parsed.extra;
    const end = parsed.periodEnd || Number(sub.current_period_end) || null;
    if (end) p.period_end = iso(end);
    if (sub.status === "trialing" && sub.trial_end) p.trial_ends_at = iso(Number(sub.trial_end));
    const pend = pendingFrom(typeof sub.schedule === "object" ? sub.schedule : null, byId);
    p.pending_plan = pend?.plan ?? null; p.pending_interval = pend?.interval ?? null; p.pending_at = pend ? iso(pend.at) : null;
  }
  if (status) {
    p.status = status;
    if (status === "active" || status === "trialing") {
      p.past_due_since = null; p.read_only_since = null; p.held_since = null;
      p.payment_failed_notice_at = null; p.read_only_notice_at = null; p.held_notice_at = null;
    } else if (status === "past_due") {
      if (!cur.past_due_since) p.past_due_since = now.toISOString();
    } else if (status === "read_only") {
      if (ctx?.org?.status !== "read_only" && ctx?.org?.status !== "held") { p.read_only_since = now.toISOString(); p.read_only_notice_at = null; }
    }
  }
  await db.rpc("org_billing_set", { p_org: orgId, p });
  return p;
}

/** Bring the extra-properties line in step with the number of properties the company has now. Returns what changed. */
export async function syncExtras(db: any, s: Stripe, orgId: string): Promise<{ changed: boolean; from?: number; to?: number; skipped?: string }> {
  const { data: ctx } = await db.rpc("org_billing_context", { p_org: orgId, p_user: null });
  const b: Row = ctx?.billing || {};
  if (!ctx?.org || b.exempt || !b.stripe_subscription_id) return { changed: false, skipped: "no subscription" };
  const sub = await getSubscription(s, b.stripe_subscription_id);
  if (!["trialing", "active", "past_due"].includes(sub.status)) return { changed: false, skipped: "not live" };
  const { byKey, byId } = await s.prices();
  const parsed = parseItems(sub.items?.data || [], byId);
  if (!parsed.plan || !parsed.interval || !parsed.baseItem) return { changed: false, skipped: "unknown plan" };
  const want = extraQty(parsed.plan, Number(ctx.billed) || 0);
  const have = parsed.extra;
  const sched = typeof sub.schedule === "object" ? sub.schedule : null;
  if (want === have && !sched) return { changed: false };
  if (sched && sched.phases?.length) {
    // The account is moving to another plan at the end of the term: keep both phases in step with the property count.
    const phases = sched.phases.map((ph: Row) => {
      const pp = parseItems(ph.items || [], byId);
      const items: Row[] = [{ price: typeof ph.items[0].price === "string" ? ph.items[0].price : ph.items[0].price.id, quantity: 1 }];
      const base = (ph.items as Row[]).find((i) => { const k = byId[typeof i.price === "string" ? i.price : i.price.id]; return k && k.includes("_base_"); });
      if (base) items[0] = { price: typeof base.price === "string" ? base.price : base.price.id, quantity: 1 };
      const q = pp.plan ? extraQty(pp.plan, Number(ctx.billed) || 0) : 0;
      if (pp.plan && pp.interval && q > 0) items.push({ price: byKey[priceKey(pp.plan, "extra", pp.interval)].id, quantity: q });
      return { items, start_date: ph.start_date, end_date: ph.end_date ?? undefined, proration_behavior: "none" };
    });
    const before = JSON.stringify(sched.phases.map((ph: Row) => (ph.items || []).map((i: Row) => i.quantity)));
    const after = JSON.stringify(phases.map((ph: Row) => ph.items.map((i: Row) => i.quantity)));
    if (before !== after) {
      await s.call("POST", `/v1/subscription_schedules/${sched.id}`, { phases, end_behavior: "release" });
      await applySubscription(db, s, orgId, await getSubscription(s, sub.id));
      return { changed: true, from: have, to: want };
    }
    return { changed: false };
  }
  const items: Row[] = [];
  if (want > 0) items.push(parsed.extraItem ? { id: parsed.extraItem.id, quantity: want } : { price: byKey[priceKey(parsed.plan, "extra", parsed.interval)].id, quantity: want });
  else if (parsed.extraItem) items.push({ id: parsed.extraItem.id, deleted: true });
  // More properties are charged for the rest of the term right away; fewer properties take effect at the next renewal, with no refund.
  await s.call("POST", `/v1/subscriptions/${sub.id}`, { items, proration_behavior: want > have ? "create_prorations" : "none" });
  await applySubscription(db, s, orgId, await getSubscription(s, sub.id));
  return { changed: true, from: have, to: want };
}

// ─── webhook signature ───────────────────────────────────────────────────────────────────────────────────────────
export async function verifySignature(raw: string, header: string, secret: string, nowSec: number, tolerance = 300): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = header.split(",").map((x) => x.trim().split("="));
  const t = Number(parts.find((p) => p[0] === "t")?.[1]);
  const sigs = parts.filter((p) => p[0] === "v1").map((p) => p[1]);
  if (!t || !sigs.length || Math.abs(nowSec - t) > tolerance) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${raw}`)));
  const hex = Array.from(mac).map((b) => b.toString(16).padStart(2, "0")).join("");
  return sigs.some((x) => safeEqual(hex, x));
}
export function safeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

// ─── email (Resend) ──────────────────────────────────────────────────────────────────────────────────────────────
export const APP_URL = () => (env("ORG_BILLING_APP_URL") || "https://pm.trysteadwell.app").replace(/\/+$/, "");
const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const money = (n: number) => "$" + n.toLocaleString("en-US");
const longDate = (d: string | Date) => new Date(d).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "America/New_York" });

export type Mail = { subject: string; text: string; html: string };
function wrap(title: string, paras: string[], button?: { label: string; url: string }): Mail {
  const text = [title, "", ...paras, ...(button ? ["", `${button.label}: ${button.url}`] : []), "", "Steadwell for Property Managers", "Questions? Reply to this email."].join("\n");
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#1f2a25;max-width:560px;margin:0 auto;padding:24px">` +
    `<h2 style="font-family:Georgia,serif;color:#234a3d;margin:0 0 16px">${esc(title)}</h2>` +
    paras.map((p) => `<p style="line-height:1.55;margin:0 0 14px">${esc(p)}</p>`).join("") +
    (button ? `<p style="margin:22px 0"><a href="${esc(button.url)}" style="background:#234a3d;color:#f4eddf;padding:12px 20px;border-radius:6px;text-decoration:none;display:inline-block">${esc(button.label)}</a></p>` : "") +
    `<p style="color:#5b665f;font-size:13px;margin-top:28px">Steadwell for Property Managers. Questions? Reply to this email.</p></div>`;
  return { subject: title, text, html };
}
export function trialReminderMail(o: { company: string; plan: PlanKey; interval: Interval; billed: number; trialEnds: string }): Mail {
  const amount = amountFor(o.plan, o.interval, o.billed);
  const per = o.interval === "year" ? "year" : "month";
  return wrap(`Your Steadwell trial ends on ${longDate(o.trialEnds)}`, [
    `${o.company} is on a free trial of the ${PLAN_DEFS[o.plan].name} plan. On ${longDate(o.trialEnds)} the card on file will be charged ${money(amount)} for the first ${per}, based on ${o.billed} ${o.billed === 1 ? "property" : "properties"} today.`,
    "If you do not want to continue, cancel before then and you will not be charged. You keep full access until the trial ends.",
  ], { label: "Review or cancel your plan", url: `${APP_URL()}/app/settings/billing?billing=cancel` });
}
export function renewalMail(o: { company: string; plan: PlanKey; interval: Interval; billed: number; renewsAt: string; change?: { plan: PlanKey; interval: Interval } | null }): Mail {
  const plan = o.change?.plan ?? o.plan, interval = o.change?.interval ?? o.interval;
  const amount = amountFor(plan, interval, o.billed);
  const per = interval === "year" ? "year" : "month";
  return wrap(`Your Steadwell yearly plan renews on ${longDate(o.renewsAt)}`, [
    `The yearly ${PLAN_DEFS[o.plan].name} plan for ${o.company} renews on ${longDate(o.renewsAt)}.`,
    ...(o.change ? [`As you chose, at renewal it changes to the ${PLAN_DEFS[plan].name} plan, billed ${interval === "year" ? "yearly" : "monthly"}.`] : []),
    `The card on file will be charged ${money(amount)} for the next ${per}, based on ${o.billed} ${o.billed === 1 ? "property" : "properties"} counted today. Adding or removing properties before then can change the amount.`,
    `To stop the renewal, cancel before ${longDate(o.renewsAt)}. You keep full access until then.`,
  ], { label: "Review or cancel your plan", url: `${APP_URL()}/app/settings/billing?billing=cancel` });
}
export function paymentFailedMail(o: { company: string }): Mail {
  return wrap("We could not take your Steadwell payment", [
    `The last payment for ${o.company} did not go through. Nothing is lost. You keep full access for 14 days while you update the card.`,
    "If the payment is still unpaid after 14 days, the account becomes read-only. You can still view and download everything, and it returns to normal as soon as the payment goes through.",
  ], { label: "Update your card", url: `${APP_URL()}/app/settings/billing` });
}
export function readOnlyMail(o: { company: string }): Mail {
  return wrap(`${o.company} is now read-only on Steadwell`, [
    "The account is read-only because there is no active plan or the last payment did not go through. You can still sign in, view your records and download your data.",
    "Choose a plan or fix the payment and everything works again right away. Your records are kept.",
  ], { label: "Choose a plan", url: `${APP_URL()}/app/settings/billing?billing=plans` });
}
export function heldMail(o: { company: string }): Mail {
  return wrap(`${o.company} is on hold at Steadwell`, [
    "The account has been read-only for 60 days, so it is now on hold. Nothing has been deleted. We keep the records for 12 months from today.",
    "To reopen the account, reply to this email or choose a plan from the sign-in page. If you want your data exported first, reply and we will arrange it.",
  ]);
}

export async function sendMail(to: string, mail: Mail, fetchFn: typeof fetch = fetch): Promise<boolean> {
  const key = env("RESEND_API_KEY");
  if (!key) return false;
  const res = await fetchFn("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: env("ORG_BILLING_FROM") || "Steadwell <hello@trysteadwell.app>", to: [to], subject: mail.subject, html: mail.html, text: mail.text }),
  });
  return res.ok;
}
/** Sends one email to each address. True when every one was accepted (or there was nobody to send to). */
export async function sendAll(emails: string[], mail: Mail, fetchFn: typeof fetch = fetch): Promise<boolean> {
  let all = true;
  for (const e of Array.from(new Set(emails || []))) { try { if (!(await sendMail(e, mail, fetchFn))) all = false; } catch { all = false; } }
  return all;
}
