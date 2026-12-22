// Supabase Edge Function: org-request  (photos on work requests and the "declined" and "done" emails, Steadwell for Property Managers)
// Deploy:  supabase functions deploy org-request --no-verify-jwt --project-ref hjkyameroqufaojuerns
// Secrets: RESEND_API_KEY (already set). Requires steadwell-manager-m19.sql and m20.sql. It does not touch the homeowner app.
//
// Request (POST, JSON):
//   { action: "photo", key, data }        key = the ticket the request form got back; data = one JPEG as base64. No sign-in.
//   { action: "declined", request_id }    with Authorization: Bearer <team member's session token>. Emails the requester once.
//   { action: "done", task_id }           with Authorization: Bearer <team member's session token>. Tells requesters their work is finished, once.

export type Deps = { admin?: any; fetch?: typeof fetch };
const env = (k: string) => Deno.env.get(k) ?? "";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUCKET = "org-photos";
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_BODY = 2_900_000;
export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const fail = (error: string, status = 400) => json({ ok: false, error }, status);

async function adminClient(deps: Deps) {
  if (deps.admin) return deps.admin;
  const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2");
  return createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false, autoRefreshToken: false } });
}

export function jpegBytes(data: unknown): Uint8Array | null {
  if (typeof data !== "string" || data.length < 100 || data.length > Math.ceil(MAX_BYTES / 3) * 4) return null;
  let raw: string;
  try { raw = atob(data); } catch { return null; }
  if (raw.length > MAX_BYTES || raw.charCodeAt(0) !== 0xff || raw.charCodeAt(1) !== 0xd8 || raw.charCodeAt(2) !== 0xff) return null;
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const oneLine = (s: unknown, n: number) => String(s ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, n);

function page(lines: string[]) {
  const text = lines.join("\n\n") + "\n\nSent through Steadwell.";
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1d2b25;max-width:560px">`
    + lines.map((l) => `<p style="white-space:pre-wrap">${esc(l)}</p>`).join("")
    + `<p style="color:#6b746f;font-size:13px">Sent through Steadwell.</p></div>`;
  return { text, html };
}

export function declinedMail(o: { company: string; property: string; title: string; reason: string }) {
  const company = oneLine(o.company, 120), title = oneLine(o.title, 120), property = oneLine(o.property, 120);
  const subject = oneLine(`Your request to ${company}: ${title}`, 180);
  const lines = [
    `${company} reviewed your request "${title}" for ${property} and will not be making a work order for it.`,
    `Their reason: ${String(o.reason ?? "").trim()}`,
    `If you have questions, reply to this email to reach ${company}.`,
  ];
  return { subject, ...page(lines) };
}

export function doneMail(o: { company: string; property: string; title: string }) {
  const company = oneLine(o.company, 120), title = oneLine(o.title, 120), property = oneLine(o.property, 120);
  const subject = oneLine(`Done: your request to ${company}: ${title}`, 180);
  const lines = [
    `The work for your request "${title}" at ${property} has been marked done by ${company}.`,
    `If something is still not right, reply to this email to reach ${company}.`,
  ];
  return { subject, ...page(lines) };
}

export async function handler(req: Request, deps: Deps = {}): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return fail("Method not allowed.", 405);
  if (Number(req.headers.get("content-length") || 0) > MAX_BODY) return fail("That photo is too large.", 413);
  let body: Record<string, unknown>;
  try {
    const raw = await req.text();
    if (raw.length > MAX_BODY) return fail("That photo is too large.", 413);
    body = JSON.parse(raw);
  } catch { return fail("Bad request."); }
  if (!body || typeof body !== "object") return fail("Bad request.");

  try {
    if (body.action === "photo") {
      if (typeof body.key !== "string" || !UUID.test(body.key)) return fail("Bad request.");
      const bytes = jpegBytes(body.data);
      if (!bytes) return fail("That photo could not be read.");
      const admin = await adminClient(deps);
      const { data: prefix, error } = await admin.rpc("org_request_photo_begin", { p_key: body.key });
      if (error) throw new Error(error.message);
      if (!prefix) return fail("No more photos can be added to that request.", 409);
      const path = `${prefix}/${crypto.randomUUID()}.jpg`;
      const store = admin.storage.from(BUCKET);
      const up = await store.upload(path, bytes, { contentType: "image/jpeg", upsert: false });
      if (up.error) throw new Error(up.error.message);
      const { data: added, error: addErr } = await admin.rpc("org_request_photo_add", { p_key: body.key, p_path: path });
      if (addErr || !added) {
        await store.remove([path]);
        if (addErr) throw new Error(addErr.message);
        return fail("No more photos can be added to that request.", 409);
      }
      return json({ ok: true });
    }

    if (body.action === "declined" || body.action === "done") {
      const declined = body.action === "declined";
      const id = declined ? body.request_id : body.task_id;
      const auth = req.headers.get("Authorization") || "";
      if (!auth.startsWith("Bearer ")) return fail("Sign in again.", 401);
      if (typeof id !== "string" || !UUID.test(id)) return fail("Bad request.");
      const admin = await adminClient(deps);
      const { data: ures } = await admin.auth.getUser(auth.slice(7));
      if (!ures?.user) return fail("Sign in again.", 401);
      const key = env("RESEND_API_KEY");
      if (!key) return fail("Email is not set up yet.", 503);
      const { data: ctx, error } = declined
        ? await admin.rpc("org_request_reply_begin", { p_user: ures.user.id, p_request: id })
        : await admin.rpc("org_request_done_begin", { p_user: ures.user.id, p_task: id });
      if (error || !ctx) throw new Error(error?.message || "no context");
      if (!ctx.ok) return fail(ctx.error, 409);
      const from = env("ORG_REQUEST_FROM") || "Steadwell <hello@trysteadwell.app>";
      // One email each, so nobody sees anyone else's address.
      const send = async (to: string, mail: { subject: string; html: string; text: string }) => {
        try {
          const res = await (deps.fetch ?? fetch)("https://api.resend.com/emails", {
            method: "POST",
            headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
            body: JSON.stringify({ from, to: [to], subject: mail.subject, html: mail.html, text: mail.text, ...(ctx.reply_to ? { reply_to: ctx.reply_to } : {}) }),
          });
          return res.ok;
        } catch { return false; }
      };
      let sent = 0, failed = 0;
      if (declined) {
        const mail = declinedMail(ctx);
        for (const to of [ctx.to, ...(Array.isArray(ctx.also) ? ctx.also : [])]) (await send(to, mail)) ? sent++ : failed++;
        if (!sent) {
          await admin.rpc("org_request_reply_undo", { p_request: id });
          return fail("The email could not be sent. Try again.", 502);
        }
      } else {
        for (const m of Array.isArray(ctx.mail) ? ctx.mail : []) {
          if (await send(m.to, doneMail({ company: ctx.company, property: ctx.property, title: m.title }))) sent++;
          else { failed++; await admin.rpc("org_request_done_undo", { p_request: m.id }); }
        }
      }
      return json({ ok: true, sent, failed });
    }
    return fail("Bad request.");
  } catch (e) {
    console.error("org-request", String((e as Error)?.message || e).slice(0, 200));
    return fail("Something went wrong. Try again.", 500);
  }
}

Deno.serve((req) => handler(req));
