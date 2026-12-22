// Supabase Edge Function: org-mail  (invite emails and owner emails, Steadwell for Property Managers)
// Deploy:  supabase functions deploy org-mail --no-verify-jwt --project-ref hjkyameroqufaojuerns
// Secrets: RESEND_API_KEY (already set). Every call must carry the signed-in person's token; it is checked below.
//
//   { action: "invite",  invite_id }              company admin. Emails (or re-emails) a pending invite.
//   { action: "visit",   visit_id }               team. Sends the owner email for a just-finished inspection, if wanted.
//   { action: "preview", client_id | visit_id }   team. Returns what the owner would get. Sends nothing.
import { CORS, json, env, type Row, UUID } from "../_shared/pm-billing.ts";
import {
  appBase, claim, unclaim, deliver, sentSince, inviteMail, INVITE_CAP, sendVisit, visitContent, ownerMail, recipients, one,
  ORG_COLS, CLIENT_COLS, PROPERTY_COLS, VISIT_COLS, paying, type Ctx,
} from "../_shared/pm-mail.ts";

export type Deps = { admin?: any; fetch?: typeof fetch; now?: () => Date };

async function adminClient(deps: Deps) {
  if (deps.admin) return deps.admin;
  const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2");
  return createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false, autoRefreshToken: false } });
}
const fail = (error: string, status = 400) => json({ ok: false, error }, status);
const TEAM = ["admin", "manager", "staff"];

export async function handler(req: Request, deps: Deps = {}): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return fail("Not allowed.", 405);
  try {
    const auth = req.headers.get("Authorization") || "";
    if (!auth.startsWith("Bearer ")) return fail("Sign in again.", 401);
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return fail("Bad request.");
    const db = await adminClient(deps);
    const { data: ures } = await db.auth.getUser(auth.slice(7));
    const user = ures?.user;
    if (!user) return fail("Sign in again.", 401);
    const ctx: Ctx = { db, fetch: deps.fetch, now: deps.now, base: appBase(req.headers.get("origin")) };
    const now = deps.now ? deps.now() : new Date();
    const id = (k: string) => (typeof body[k] === "string" && UUID.test(body[k]) ? (body[k] as string) : "");

    if (body.action === "invite") {
      if (!id("invite_id")) return fail("Bad request.");
      const invite = await one(db, "org_invites", "id,org_id,email,role,accepted_at", id("invite_id"));
      if (!invite || invite.accepted_at) return fail("That invite is no longer waiting.", 404);
      const { data: me } = await db.from("org_members").select("role").eq("org_id", invite.org_id).eq("user_id", user.id).limit(1);
      if (me?.[0]?.role !== "admin") return fail("Only a company admin can send invites.", 403);
      const org = await one(db, "organizations", ORG_COLS, invite.org_id);
      if (!org || org.status === "held" || org.status === "closed") return fail("This account can't send invites right now.", 403);
      if (!(await paying(db, org.id))) return fail("Add a card on the Account page before emailing invites. You can still send the link yourself.", 403);
      if (!env("RESEND_API_KEY")) return fail("Email is not set up yet.", 503);
      const recent = await sentSince(ctx, invite.org_id, ["invite"], 86400000);
      if (recent.some((r: Row) => r.email === invite.email && now.getTime() - new Date(r.sent_at).getTime() < 120000)) {
        return fail("That invite was just emailed. Try again in a couple of minutes.", 429);
      }
      if (recent.length >= INVITE_CAP) return fail("That is the most invite emails for one day. Send them the link instead.", 429);
      const row = { org_id: invite.org_id, client_id: null, kind: "invite", ref: `${invite.id}:${now.getTime()}`, email: invite.email, sent_at: now.toISOString() };
      await claim(db, row);
      const mail = inviteMail({ company: org.name, inviter: user.email || "Your company", email: invite.email, role: invite.role, base: ctx.base!, profile: org.org_profile });
      const ok = await deliver(ctx, { to: invite.email, mail, company: org.name, replyTo: user.email });
      if (!ok) { await unclaim(db, row); return fail("The email could not be sent. Try again, or send them the link.", 502); }
      return json({ ok: true, sent: [invite.email] });
    }

    if (body.action === "visit") {
      if (!id("visit_id")) return fail("Bad request.");
      const visit = await one(db, "org_visits", "id,property_id", id("visit_id"));
      if (!visit) return fail("Inspection not found.", 404);
      const { data: role } = await db.rpc("sw_org_property_role_for", { p_user: user.id, p_property: visit.property_id });
      if (!TEAM.includes(role)) return fail("Inspection not found.", 404);
      const r = await sendVisit(ctx, visit.id);
      return json(r, r.ok ? 200 : 502);
    }

    if (body.action === "preview") {
      let visit: Row | null = null, property: Row | null = null;
      if (id("visit_id")) {
        visit = await one(db, "org_visits", VISIT_COLS, id("visit_id"));
        if (visit) property = await one(db, "profiles", PROPERTY_COLS, visit.property_id);
      } else if (id("client_id")) {
        const { data: props } = await db.from("profiles").select(PROPERTY_COLS).eq("org_client_id", id("client_id")).is("org_archived_at", null).limit(500);
        const list = (props || []) as Row[];
        if (list.length) {
          const { data: last } = await db.from("org_visits").select(VISIT_COLS).in("property_id", list.map((p) => p.id)).eq("status", "done")
            .order("finished_at", { ascending: false }).limit(1);
          visit = last?.[0] || null;
          if (visit) property = list.find((p) => p.id === visit!.property_id) || null;
        }
      } else return fail("Bad request.");
      if (!visit || !property || visit.status !== "done") return fail("Finish an inspection for one of their properties first, then preview it.", 404);
      const { data: role } = await db.rpc("sw_org_property_role_for", { p_user: user.id, p_property: property.id });
      if (!TEAM.includes(role)) return fail("Inspection not found.", 404);
      const org = await one(db, "organizations", ORG_COLS, visit.org_id);
      const client = property.org_client_id ? await one(db, "org_clients", CLIENT_COLS, property.org_client_id) : null;
      if (!org || !client) return fail("This property has no client, so no owner email would be sent.", 404);
      const content = await visitContent(ctx, org, client, property, visit, 3600);
      const mail = ownerMail(ctx, org, content, null);
      return json({ ok: true, subject: mail.subject, html: mail.html, to: recipients(client), pref: client.report_pref, on: !!org.owner_emails_at });
    }

    return fail("Bad request.");
  } catch (e) {
    console.error("org-mail", String((e as Error)?.message || e).slice(0, 300));
    return fail("Something went wrong. Try again.", 500);
  }
}

Deno.serve((req) => handler(req));
