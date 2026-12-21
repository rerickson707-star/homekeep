// Supabase Edge Function: org-billing  (Stripe checkout, plan changes and cancelling, Steadwell for Property Managers)
// Deploy:  supabase functions deploy org-billing --no-verify-jwt --project-ref hjkyameroqufaojuerns
// Secrets: STRIPE_PM_SECRET_KEY (a separate key from the homeowner app's), optional STRIPE_PM_PORTAL_CONFIG, ORG_BILLING_APP_URL.
// Requires steadwell-manager-m17.sql. It never touches the homeowner Stripe account or tables.
//
// Request (POST, Authorization: Bearer <user session token>):
//   { action: "checkout",    org_id, plan, interval }   start the card-and-trial Stripe page
//   { action: "confirm",     org_id, session_id }       after coming back from Stripe: read the result now instead of waiting for the webhook
//   { action: "portal",      org_id }                   Stripe's page for the card and invoices
//   { action: "change_plan", org_id, plan, interval }   upgrades now; downgrades at the end of the paid term
//   { action: "cancel" | "resume", org_id }
//   { action: "sync_count",  org_id }                   any team member: bills for the properties the company has now
// Only the company admin can do anything except sync_count.
import {
  CORS, json, env, UUID, Row, stripeClient, StripeError, plainStripe, isPlan, isInterval, priceKey, extraQty, fits, overCapMessage,
  getSubscription, applySubscription, syncExtras, parseItems, PlanKey, Interval, PLAN_DEFS, Stripe,
} from "../_shared/pm-billing.ts";

export type Deps = { admin?: any; stripe?: Stripe; now?: () => Date };

async function adminClient(deps: Deps) {
  if (deps.admin) return deps.admin;
  const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2");
  return createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false, autoRefreshToken: false } });
}
const ORIGIN_OK = /^(https:\/\/([a-z0-9-]+\.)*trysteadwell\.app|https:\/\/[a-z0-9-]+\.vercel\.app|http:\/\/localhost:\d+)$/;
function returnBase(req: Request): string {
  const o = req.headers.get("Origin") || "";
  return ORIGIN_OK.test(o) ? o : (env("ORG_BILLING_APP_URL") || "https://pm.trysteadwell.app").replace(/\/+$/, "");
}
const fail = (code: string, error: string, status = 400) => json({ ok: false, code, error }, status);
const rank = (plan: PlanKey, interval: Interval) => PLAN_DEFS[plan].rank * 10 + (interval === "year" ? 1 : 0);

export async function handler(req: Request, deps: Deps = {}): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, code: "method" }, 405);
  const auth = req.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return fail("unauthorized", "Sign in again.", 401);
  const admin = await adminClient(deps);
  const { data: ures } = await admin.auth.getUser(auth.slice(7));
  const user = ures?.user;
  if (!user) return fail("unauthorized", "Sign in again.", 401);

  let body: Row = {};
  try { const raw = await req.text(); if (raw.length > 4000) return fail("too_large", "Too large.", 413); body = JSON.parse(raw); } catch { return fail("bad_request", "Bad request."); }
  if (!body || typeof body !== "object" || typeof body.org_id !== "string" || !UUID.test(body.org_id)) return fail("bad_request", "Bad request.");
  const action = String(body.action || "");
  if (!["checkout", "confirm", "portal", "change_plan", "cancel", "resume", "sync_count"].includes(action)) return fail("bad_request", "Bad request.");
  const secret = env("STRIPE_PM_SECRET_KEY");
  if (!deps.stripe && !secret) return fail("not_configured", "Billing is not set up yet.", 503);
  if (!deps.stripe && secret.startsWith("sk_live_") && env("ORG_BILLING_ALLOW_LIVE") !== "yes") return fail("not_configured", "Billing is still in test mode.", 503);
  const s = deps.stripe ?? stripeClient(secret);
  const now = deps.now ? deps.now() : new Date();

  const { data: ctx, error: ctxErr } = await admin.rpc("org_billing_context", { p_org: body.org_id, p_user: user.id });
  if (ctxErr || !ctx) return fail("not_found", "That company could not be found.", 404);
  if (!ctx.role) return fail("no_access", "You are not on this company.", 403);
  const b: Row = ctx.billing || {};
  const billed = Number(ctx.billed) || 0;

  try {
    if (action === "sync_count") {
      const r = await syncExtras(admin, s, body.org_id);
      return json({ ok: true, ...r });
    }
    if (ctx.role !== "admin") return fail("admin_only", "Only a company admin can change billing.", 403);

    if (action === "checkout") {
      if (!isPlan(body.plan) || !isInterval(body.interval)) return fail("bad_request", "Choose a plan and a billing period.");
      if (b.stripe_subscription_id) return fail("already", "This company already has a plan. Use Change plan.", 409);
      if (!fits(body.plan, billed)) return fail("too_many", overCapMessage(body.plan, billed), 409);
      const { byKey } = await s.prices();
      let customer = b.stripe_customer_id as string | null;
      if (!customer) {
        const c = await s.call("POST", "/v1/customers", { email: ctx.email || undefined, name: ctx.org.name, metadata: { org_id: body.org_id } }, `swpm-cust-${body.org_id}`);
        customer = c.id;
        await admin.rpc("org_billing_set", { p_org: body.org_id, p: { stripe_customer_id: customer } });
      }
      const qty = extraQty(body.plan, billed);
      const line_items: Row[] = [{ price: byKey[priceKey(body.plan, "base", body.interval)].id, quantity: 1 }];
      if (qty > 0) line_items.push({ price: byKey[priceKey(body.plan, "extra", body.interval)].id, quantity: qty });
      // The 14 days come from the company's own trial clock. Under 48 hours left (or already over) means no trial: the card is charged now.
      const trialEnd = ctx.org.status === "trialing" && ctx.org.trial_ends_at ? Math.floor(new Date(ctx.org.trial_ends_at).getTime() / 1000) : 0;
      const trial = trialEnd && trialEnd - Math.floor(now.getTime() / 1000) >= 48 * 3600 ? trialEnd : 0;
      const base = returnBase(req);
      const sub_data: Row = { metadata: { org_id: body.org_id } };
      if (trial) { sub_data.trial_end = trial; sub_data.trial_settings = { end_behavior: { missing_payment_method: "cancel" } }; }
      const session = await s.call("POST", "/v1/checkout/sessions", {
        mode: "subscription", customer, client_reference_id: body.org_id, line_items,
        payment_method_collection: "always", billing_address_collection: "auto", allow_promotion_codes: false,
        subscription_data: sub_data, metadata: { org_id: body.org_id },
        success_url: `${base}/app/settings/billing?billing=done&session_id={CHECKOUT_SESSION_ID}`, cancel_url: `${base}/app/settings/billing?billing=back`,
      });
      return json({ ok: true, url: session.url, trial: !!trial });
    }

    if (action === "confirm") {
      if (typeof body.session_id !== "string" || !/^cs_[A-Za-z0-9_]+$/.test(body.session_id)) return fail("bad_request", "Bad request.");
      const sess = await s.call("GET", `/v1/checkout/sessions/${body.session_id}`);
      if (sess.client_reference_id !== body.org_id) return fail("no_access", "That checkout belongs to another company.", 403);
      const subId = typeof sess.subscription === "string" ? sess.subscription : sess.subscription?.id;
      if (!subId) return json({ ok: true, pending: true });
      await applySubscription(admin, s, body.org_id, await getSubscription(s, subId), now);
      return json({ ok: true });
    }

    if (action === "portal") {
      if (!b.stripe_customer_id) return fail("no_customer", "There is no card on file yet. Choose a plan first.", 409);
      const cfg = env("STRIPE_PM_PORTAL_CONFIG");
      const p = await s.call("POST", "/v1/billing_portal/sessions", { customer: b.stripe_customer_id, return_url: `${returnBase(req)}/app/settings/billing?billing=back`, configuration: cfg || undefined });
      return json({ ok: true, url: p.url });
    }

    // Everything below needs a live subscription.
    if (!b.stripe_subscription_id) return fail("no_plan", "This company has no plan yet. Choose one first.", 409);
    const sub = await getSubscription(s, b.stripe_subscription_id);
    const releaseSchedule = async () => { const sid = typeof sub.schedule === "string" ? sub.schedule : sub.schedule?.id; if (sid) await s.call("POST", `/v1/subscription_schedules/${sid}/release`); };
    const refresh = async () => applySubscription(admin, s, body.org_id, await getSubscription(s, sub.id), now);

    if (action === "cancel") {
      if (!["trialing", "active", "past_due"].includes(sub.status)) return fail("not_live", "This plan is not active.", 409);
      await releaseSchedule();
      await s.call("POST", `/v1/subscriptions/${sub.id}`, { cancel_at_period_end: true });
      await refresh();
      return json({ ok: true });
    }
    if (action === "resume") {
      if (!sub.cancel_at_period_end) return json({ ok: true });
      await s.call("POST", `/v1/subscriptions/${sub.id}`, { cancel_at_period_end: false });
      await refresh();
      return json({ ok: true });
    }

    // change_plan
    if (!isPlan(body.plan) || !isInterval(body.interval)) return fail("bad_request", "Choose a plan and a billing period.");
    if (!["trialing", "active"].includes(sub.status)) return fail("not_live", "Fix the payment first, then change the plan.", 409);
    if (!fits(body.plan, billed)) return fail("too_many", overCapMessage(body.plan, billed), 409);
    const { byKey, byId } = await s.prices();
    const cur = parseItems(sub.items?.data || [], byId);
    if (!cur.plan || !cur.interval || !cur.baseItem) return fail("unknown", "This plan could not be read. Contact support.", 409);
    const qty = extraQty(body.plan, billed);
    const target: Row[] = [{ price: byKey[priceKey(body.plan, "base", body.interval)].id, quantity: 1 }];
    if (qty > 0) target.push({ price: byKey[priceKey(body.plan, "extra", body.interval)].id, quantity: qty });

    if (cur.plan === body.plan && cur.interval === body.interval) { await releaseSchedule(); await refresh(); return json({ ok: true, result: "same" }); }

    const upgrade = rank(body.plan, body.interval) > rank(cur.plan, cur.interval);
    const immediate = sub.status === "trialing" || upgrade;
    await releaseSchedule();
    if (immediate) {
      const items: Row[] = [{ id: cur.baseItem.id, price: target[0].price }];
      if (qty > 0) items.push(cur.extraItem ? { id: cur.extraItem.id, price: target[1].price, quantity: qty } : { price: target[1].price, quantity: qty });
      else if (cur.extraItem) items.push({ id: cur.extraItem.id, deleted: true });
      await s.call("POST", `/v1/subscriptions/${sub.id}`, {
        items, proration_behavior: sub.status === "trialing" ? "none" : "always_invoice", payment_behavior: "error_if_incomplete", cancel_at_period_end: false,
      });
      await refresh();
      return json({ ok: true, result: "now" });
    }
    // A downgrade (or paying monthly after yearly) waits for the end of the paid term, so nothing already paid for is taken away.
    const sch = await s.call("POST", "/v1/subscription_schedules", { from_subscription: sub.id });
    const phase0 = sch.phases?.[0];
    const keep: Row[] = [{ price: cur.baseItem.price.id ?? cur.baseItem.price, quantity: 1 }];
    if (cur.extraItem) keep.push({ price: cur.extraItem.price.id ?? cur.extraItem.price, quantity: cur.extra });
    await s.call("POST", `/v1/subscription_schedules/${sch.id}`, {
      end_behavior: "release", proration_behavior: "none",
      phases: [{ items: keep, start_date: phase0.start_date, end_date: phase0.end_date }, { items: target }],
    });
    await s.call("POST", `/v1/subscriptions/${sub.id}`, { cancel_at_period_end: false });
    await refresh();
    return json({ ok: true, result: "scheduled" });
  } catch (e) {
    console.error("org-billing", action, e instanceof StripeError ? `${e.status} ${e.code} ${e.message}`.slice(0, 300) : String((e as Error)?.message || e).slice(0, 300));
    const status = e instanceof StripeError && e.status < 500 ? 402 : 502;
    return fail("billing_error", plainStripe(e), status);
  }
}

Deno.serve((req) => handler(req));
