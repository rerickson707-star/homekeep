// Supabase Edge Function: org-billing-sweep  (the daily billing check, Steadwell for Property Managers)
// Deploy:  supabase functions deploy org-billing-sweep --no-verify-jwt --project-ref hjkyameroqufaojuerns
// Secrets: STRIPE_PM_SECRET_KEY, ORG_BILLING_SWEEP_SECRET, RESEND_API_KEY (already set).
// Called once a day by the schedule in steadwell-manager-m17-cron.sql with the header x-cron-secret.
//
// Every day it: (1) moves accounts along (no card after the trial, 14 days unpaid -> read-only; 60 days read-only -> on hold; nothing is deleted),
// (2) emails the trial reminder 7 to 8 days before the first charge with a cancel link, the read-only notice and the on-hold notice,
// (3) brings Stripe's extra-property line in step with each company's property count,
// (4) emails company admins before a yearly plan renews,
// (5) sends weekly and monthly owner emails that are due, and any visit email that did not go out at the time.
import {
  CORS, json, env, Row, stripeClient, safeEqual, PLAN_DEFS, isPlan, isInterval, trialReminderMail, readOnlyMail, heldMail, renewalMail, sendAll, syncExtras, Stripe,
} from "../_shared/pm-billing.ts";
import { runOwnerReports } from "../_shared/pm-mail.ts";

export type Deps = { admin?: any; stripe?: Stripe; now?: () => Date; fetch?: typeof fetch };

async function adminClient(deps: Deps) {
  if (deps.admin) return deps.admin;
  const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2");
  return createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false, autoRefreshToken: false } });
}

export async function handler(req: Request, deps: Deps = {}): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false }, 405);
  const secret = env("ORG_BILLING_SWEEP_SECRET");
  const sent = req.headers.get("x-cron-secret") || "";
  if (!secret || !safeEqual(sent, secret)) return json({ ok: false, error: "no" }, 401);
  const admin = await adminClient(deps);
  const f = deps.fetch ?? fetch;
  const out = { read_only: 0, held: 0, reminders: 0, synced: 0, sync_errors: 0, email_pending: 0, renewals: 0, owner: null as unknown };

  const { data: sweep, error } = await admin.rpc("org_billing_sweep");
  if (error || !sweep) { console.error("sweep", String(error?.message || "").slice(0, 200)); return json({ ok: false, error: "sweep failed" }, 500); }

  for (const o of (sweep.read_only || []) as Row[]) {
    const ok = await sendAll(o.emails || [], readOnlyMail({ company: o.name }), f);
    if (ok && (env("RESEND_API_KEY") || !(o.emails || []).length)) { await admin.rpc("org_billing_mark", { p_org: o.org_id, p_field: "read_only_notice_at" }); out.read_only++; } else out.email_pending++;
  }
  for (const o of (sweep.held || []) as Row[]) {
    const ok = await sendAll(o.emails || [], heldMail({ company: o.name }), f);
    if (ok && (env("RESEND_API_KEY") || !(o.emails || []).length)) { await admin.rpc("org_billing_mark", { p_org: o.org_id, p_field: "held_notice_at" }); out.held++; } else out.email_pending++;
  }
  for (const o of (sweep.trial_reminders || []) as Row[]) {
    if (!isPlan(o.plan) || !isInterval(o.interval)) continue;
    const ok = await sendAll(o.emails || [], trialReminderMail({ company: o.name, plan: o.plan, interval: o.interval, billed: Number(o.billed) || 0, trialEnds: o.trial_ends_at }), f);
    if (ok && (env("RESEND_API_KEY") || !(o.emails || []).length)) { await admin.rpc("org_billing_mark", { p_org: o.org_id, p_field: "trial_reminder_sent_at" }); out.reminders++; } else out.email_pending++;
  }

  const key = env("STRIPE_PM_SECRET_KEY");
  if (deps.stripe || key) {
    const s = deps.stripe ?? stripeClient(key);
    for (const id of (sweep.sync || []) as string[]) {
      try { const r = await syncExtras(admin, s, id); if (r.changed) out.synced++; }
      catch (e) { out.sync_errors++; console.error("sync", id, String((e as Error)?.message || e).slice(0, 200)); }
    }
  }
  // Yearly renewal notices, 35 days ahead. If the database update is not there yet this is skipped.
  const { data: due, error: dueError } = await admin.rpc("org_billing_renewals");
  if (dueError) console.error("renewals", String(dueError.message || "").slice(0, 200));
  for (const o of ((due || []) as Row[])) {
    if (!isPlan(o.plan) || !isInterval(o.interval)) continue;
    const change = o.pending_plan && isPlan(o.pending_plan) ? { plan: o.pending_plan, interval: isInterval(o.pending_interval) ? o.pending_interval : o.interval }
      : o.pending_interval && isInterval(o.pending_interval) && o.pending_interval !== o.interval ? { plan: o.plan, interval: o.pending_interval } : null;
    const ok = await sendAll(o.emails || [], renewalMail({ company: o.name, plan: o.plan, interval: o.interval, billed: Number(o.billed) || 0, renewsAt: o.period_end, change }), f);
    if (ok && (env("RESEND_API_KEY") || !(o.emails || []).length)) { await admin.rpc("org_billing_renewal_mark", { p_org: o.org_id, p_for: o.period_end }); out.renewals++; } else out.email_pending++;
  }

  try { out.owner = await runOwnerReports({ db: admin, fetch: f, now: deps.now }); }
  catch (e) { console.error("owner reports", String((e as Error)?.message || e).slice(0, 200)); }

  return json({ ok: true, ...out });
}

Deno.serve((req) => handler(req));
