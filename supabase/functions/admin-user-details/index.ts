// admin-user-details: read-only account and activity facts about Steadwell users, for the admin page only.
// Needs the service role because it reads the login records (email, last sign-in), which the app cannot see.
// Two actions:
//   { "action": "list" }                   -> email, last sign-in, sign-up date for every user
//   { "action": "detail", "userId": "..." } -> counts of what the person has in the app, files, last activity
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const ADMIN_EMAIL = "hello@trysteadwell.app";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

// deno-lint-ignore no-explicit-any
type Client = any;

export function makeHandler(admin: Client) {
  const slim = (u: Client) => ({
    email: u.email || null,
    last_sign_in_at: u.last_sign_in_at || null,
    created_at: u.created_at || null,
    confirmed: !!(u.email_confirmed_at || u.confirmed_at),
    providers: Array.isArray(u.app_metadata?.providers) ? u.app_metadata.providers : (u.app_metadata?.provider ? [u.app_metadata.provider] : []),
  });

  // A count that never throws: null means "could not be counted" (for example the column is named differently).
  async function count(table: string, col: string, vals: string[]): Promise<number | null> {
    try {
      if (!vals.length) return 0;
      const q = admin.from(table).select("id", { count: "exact", head: true });
      const { count: n, error } = vals.length === 1 ? await q.eq(col, vals[0]) : await q.in(col, vals);
      return error ? null : (n ?? 0);
    } catch { return null; }
  }
  async function newest(table: string, col: string, vals: string[]): Promise<string | null> {
    try {
      if (!vals.length) return null;
      const q = admin.from(table).select("created_at").order("created_at", { ascending: false }).limit(1);
      const { data, error } = vals.length === 1 ? await q.eq(col, vals[0]) : await q.in(col, vals);
      return error || !data?.length ? null : data[0].created_at;
    } catch { return null; }
  }
  async function files(userId: string): Promise<{ count: number; bytes: number } | null> {
    try {
      let count = 0, bytes = 0;
      for (let page = 0; page < 5; page++) {
        const { data, error } = await admin.storage.from("expense-files").list(userId, { limit: 1000, offset: page * 1000 });
        if (error) return page === 0 ? null : { count, bytes };
        const rows = data || [];
        rows.forEach((f: Client) => { if (f.metadata) { count++; bytes += Number(f.metadata.size) || 0; } });
        if (rows.length < 1000) break;
      }
      return { count, bytes };
    } catch { return null; }
  }

  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
    if (req.method !== "POST") return json({ error: "Use POST." }, 405);

    // Only the admin account may call this, whatever the gateway lets through.
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!token) return json({ error: "Not signed in." }, 401);
    const { data: who, error: whoErr } = await admin.auth.getUser(token);
    if (whoErr || !who?.user || String(who.user.email || "").toLowerCase() !== ADMIN_EMAIL) return json({ error: "Admin only." }, 403);

    let body: Client = {};
    try { body = await req.json(); } catch { /* no body */ }

    if (body.action === "list") {
      const users: Record<string, unknown> = {};
      for (let page = 1; page <= 20; page++) {
        const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
        if (error) return json({ error: "Could not list users." }, 500);
        const rows = data?.users || [];
        rows.forEach((u: Client) => { users[u.id] = slim(u); });
        if (rows.length < 1000) break;
      }
      return json({ users });
    }

    if (body.action === "detail") {
      const userId = String(body.userId || "");
      if (!UUID.test(userId)) return json({ error: "Bad user id." }, 400);
      const { data: au } = await admin.auth.admin.getUserById(userId);
      const { data: homes } = await admin.from("profiles").select("id").eq("user_id", userId);
      const homeIds: string[] = (homes || []).map((h: Client) => String(h.id));
      const [tasks, assets, expenses, projects, service, costs, members, docs, contractors, fileInfo] = await Promise.all([
        count("tasks", "property_id", homeIds), count("warranties", "property_id", homeIds), count("expenses", "property_id", homeIds),
        count("projects", "property_id", homeIds), count("asset_service_log", "property_id", homeIds), count("fixed_costs", "property_id", homeIds),
        count("home_members", "property_id", homeIds), count("home_documents", "user_id", [userId]), count("contractors", "user_id", [userId]), files(userId),
      ]);
      const stamps = await Promise.all([newest("tasks", "property_id", homeIds), newest("warranties", "property_id", homeIds), newest("expenses", "property_id", homeIds), newest("projects", "property_id", homeIds)]);
      const last = stamps.filter(Boolean).sort().pop() || null;
      return json({
        account: au?.user ? slim(au.user) : null,
        counts: { homes: homeIds.length, tasks, assets, expenses, projects, service_log: service, fixed_costs: costs, team_members: members, documents: docs, contractors },
        files: fileInfo,
        last_added_at: last,
      });
    }

    return json({ error: "Unknown action." }, 400);
  };
}

serve(makeHandler(createClient(Deno.env.get("SUPABASE_URL") ?? "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "", { auth: { persistSession: false, autoRefreshToken: false } })));
