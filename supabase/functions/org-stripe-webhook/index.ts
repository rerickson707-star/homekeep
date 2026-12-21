// Supabase Edge Function: org-stripe-webhook  (Stripe events for Steadwell for Property Managers)
// Deploy:  supabase functions deploy org-stripe-webhook --no-verify-jwt --project-ref hjkyameroqufaojuerns
// Secrets: STRIPE_PM_SECRET_KEY, STRIPE_PM_WEBHOOK_SECRET (whsec_...), RESEND_API_KEY (already set).
// Endpoint URL for Stripe: https://hjkyameroqufaojuerns.supabase.co/functions/v1/org-stripe-webhook
//
// Stripe signs every call. The signature is checked by hand before anything is read. Every event is handled the same way:
// fetch the subscription again from Stripe and write what it says, so events that arrive late or out of order do no harm.
import {
  CORS, json, env, UUID, Row, stripeClient, verifySignature, applySubscription, getSubscription, paymentFailedMail, sendAll, Stripe,
} from "../_shared/pm-billing.ts";

export type Deps = { admin?: any; stripe?: Stripe; now?: () => Date; fetch?: typeof fetch };

async function adminClient(deps: Deps) {
  if (deps.admin) return deps.admin;
  const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2");
  return createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false, autoRefreshToken: false } });
}
const idOf = (v: any): string | null => (typeof v === "string" ? v : v?.id) || null;

export async function handler(req: Request, deps: Deps = {}): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false }, 405);
  const secret = env("STRIPE_PM_WEBHOOK_SECRET");
  if (!secret) return json({ ok: false, error: "not configured" }, 503);
  const raw = await req.text();
  const now = deps.now ? deps.now() : new Date();
  if (!(await verifySignature(raw, req.headers.get("stripe-signature") || "", secret, Math.floor(now.getTime() / 1000)))) return json({ ok: false, error: "bad signature" }, 400);
  let event: Row;
  try { event = JSON.parse(raw); } catch { return json({ ok: false }, 400); }
  const key = env("STRIPE_PM_SECRET_KEY");
  if (!deps.stripe && !key) return json({ ok: false, error: "not configured" }, 503);
  const s = deps.stripe ?? stripeClient(key);
  const admin = await adminClient(deps);
  const obj: Row = event?.data?.object || {};
  const type = String(event?.type || "");

  try {
    // Which subscription is this about, and which company?
    let subId: string | null = null;
    let customer: string | null = idOf(obj.customer);
    let orgId: string | null = null;
    if (type.startsWith("customer.subscription.")) { subId = obj.id; orgId = obj.metadata?.org_id || null; }
    else if (type === "checkout.session.completed") {
      if (obj.mode !== "subscription") return json({ ok: true, ignored: type });
      subId = idOf(obj.subscription); orgId = obj.client_reference_id || obj.metadata?.org_id || null;
    } else if (type === "invoice.paid" || type === "invoice.payment_failed") {
      subId = idOf(obj.parent?.subscription_details?.subscription) || idOf(obj.subscription);
      orgId = obj.parent?.subscription_details?.metadata?.org_id || null;
    } else if (type.startsWith("subscription_schedule.")) { subId = idOf(obj.subscription); orgId = obj.metadata?.org_id || null; }
    else return json({ ok: true, ignored: type });

    if (!subId) return json({ ok: true, ignored: "no subscription" });
    if (!orgId || !UUID.test(orgId)) {
      const { data: found } = await admin.rpc("org_billing_find", { p_customer: customer, p_subscription: subId });
      orgId = found || null;
    }
    if (!orgId) {
      // Fall back to the subscription's own record.
      const sub0 = await s.call("GET", `/v1/subscriptions/${subId}`);
      orgId = sub0.metadata?.org_id || null;
    }
    if (!orgId || !UUID.test(orgId)) return json({ ok: true, ignored: "no company" });

    const sub = await getSubscription(s, subId);
    await applySubscription(admin, s, orgId, sub, now);
    // First time we see this event? (A repeat must not send a second email.) Logged only after it was applied, so a failed try is retried in full.
    const first = await admin.rpc("org_billing_log", { p_event: String(event.id), p_type: type, p_org: orgId, p_note: `sub ${subId}` });

    if (type === "invoice.payment_failed" && first.data === true) {
      const { data: ctx } = await admin.rpc("org_billing_context", { p_org: orgId, p_user: null });
      if (ctx?.billing && !ctx.billing.payment_failed_notice_at) {
        const { data: emails } = await admin.rpc("org_billing_recipients", { p_org: orgId, p_owners: false });
        const sent = await sendAll(emails || [], paymentFailedMail({ company: ctx.org.name }), deps.fetch ?? fetch);
        if (sent) await admin.rpc("org_billing_mark", { p_org: orgId, p_field: "payment_failed_notice_at" });
      }
    }
    return json({ ok: true, type });
  } catch (e) {
    console.error("org-stripe-webhook", type, String((e as Error)?.message || e).slice(0, 300));
    return json({ ok: false, error: "failed" }, 500); // Stripe tries again
  }
}

Deno.serve((req) => handler(req));
