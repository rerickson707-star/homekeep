// Invite emails and owner emails for Steadwell for Property Managers (used by org-mail and the daily check).
import { env, type Row } from "./pm-billing.ts";
import { sayFor, type Say } from "./pm-words.ts";

export const PHOTO_BUCKET = "org-photos";
const LIVE_APP = "https://pm.trysteadwell.app";
const DEV_APP = "https://steadwell-manager-git-dev-rerickson707-star1.vercel.app";
const SENDING = ["trialing", "active", "past_due"];
export const DAILY_CAP = 300;       // owner emails per company per day
export const INVITE_CAP = 50;       // invite emails per company per day
const PHOTO_MAX = 8;
const DAY = 86400000;
const OPEN = ["new", "awaiting_approval", "approved", "in_progress", "on_hold"];

export type Ctx = { db: any; fetch?: typeof fetch; now?: () => Date; base?: string };
export type Mail = { subject: string; html: string; text: string };

/** The app address used in links: the dev or live site the request came from, otherwise the live one. */
export function appBase(origin?: string | null): string {
  const o = String(origin || "").replace(/\/+$/, "");
  if (o === LIVE_APP || o === DEV_APP) return o;
  return (env("ORG_BILLING_APP_URL") || LIVE_APP).replace(/\/+$/, "");
}

export const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const oneLine = (v: unknown, max = 120) => String(v ?? "").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim().slice(0, max);
const isEmail = (v: unknown) => typeof v === "string" && v.length <= 320 && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(v);
const money = (n: number) => "$" + n.toLocaleString("en-US", { maximumFractionDigits: 2 });
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const nowOf = (ctx: Ctx) => (ctx.now ? ctx.now() : new Date());

/** The company's own name on the From line, with anything that could change the address removed. */
export function fromLine(company?: string): string {
  const address = env("ORG_MAIL_FROM_ADDRESS") || "hello@trysteadwell.app";
  const name = oneLine(company, 60).replace(/[<>"\\@,;:]/g, "").trim();
  return `"${name ? `${name} via Steadwell` : "Steadwell"}" <${address}>`;
}

export async function deliver(ctx: Ctx, m: { to: string; mail: Mail; company?: string; replyTo?: string; headers?: Record<string, string> }): Promise<boolean> {
  const key = env("RESEND_API_KEY");
  if (!key) return false;
  try {
    const res = await (ctx.fetch ?? fetch)("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: fromLine(m.company), to: [m.to], subject: m.mail.subject, html: m.mail.html, text: m.mail.text,
        ...(m.replyTo ? { reply_to: m.replyTo } : {}), ...(m.headers ? { headers: m.headers } : {}),
      }),
    });
    return res.ok;
  } catch { return false; }
}

async function rows(q: PromiseLike<{ data: any; error: any }>): Promise<Row[]> {
  const { data, error } = await q;
  if (error) throw new Error(error.message || "database error");
  return (data || []) as Row[];
}

/** Records that an email is going out. False when that exact one already went. */
export async function claim(db: any, row: Row): Promise<boolean> {
  const { error } = await db.from("org_mail_log").insert(row);
  if (!error) return true;
  if (error.code === "23505") return false;
  throw new Error(error.message || "could not record the email");
}
export async function unclaim(db: any, row: Row): Promise<void> {
  await db.from("org_mail_log").delete().eq("org_id", row.org_id).eq("kind", row.kind).eq("ref", row.ref).eq("email", row.email);
}
export async function sentSince(ctx: Ctx, orgId: string, kinds: string[], ms: number): Promise<Row[]> {
  return rows(ctx.db.from("org_mail_log").select("email,kind,sent_at").eq("org_id", orgId).in("kind", kinds)
    .gte("sent_at", new Date(nowOf(ctx).getTime() - ms).toISOString()).limit(1000));
}

/* ---------- the email layout ---------- */
type Block =
  | { p: string } | { h: string } | { list: { head: string; note?: string; tag?: string }[] }
  | { photos: { thumb: string; full: string; label?: string }[] } | { button: { label: string; url: string } };

export function layout(subject: string, heading: string, blocks: Block[], foot: { lines: string[]; link?: { label: string; url: string } }): Mail {
  const text: string[] = [heading, ""];
  let html = `<div style="background:#f4eddf;padding:24px 12px"><div style="font-family:Arial,Helvetica,sans-serif;color:#1f2a25;max-width:560px;margin:0 auto;background:#ffffff;border-radius:10px;padding:24px">` +
    `<h1 style="font-family:Georgia,serif;color:#234a3d;font-size:22px;line-height:1.3;margin:0 0 16px">${esc(heading)}</h1>`;
  for (const b of blocks) {
    if ("p" in b) { text.push(b.p, ""); html += `<p style="line-height:1.55;margin:0 0 14px;white-space:pre-wrap">${esc(b.p)}</p>`; }
    else if ("h" in b) { text.push(b.h.toUpperCase()); html += `<h2 style="font-family:Georgia,serif;color:#234a3d;font-size:17px;margin:22px 0 8px">${esc(b.h)}</h2>`; }
    else if ("list" in b) {
      for (const i of b.list) text.push(`- ${i.head}${i.tag ? ` (${i.tag})` : ""}${i.note ? `: ${i.note}` : ""}`);
      text.push("");
      html += b.list.map((i) => `<div style="border-top:1px solid #e3ddd0;padding:10px 0;line-height:1.5"><strong>${esc(i.head)}</strong>` +
        (i.tag ? ` <span style="color:#5b665f;font-size:13px">${esc(i.tag)}</span>` : "") +
        (i.note ? `<br><span style="white-space:pre-wrap">${esc(i.note)}</span>` : "") + `</div>`).join("");
    } else if ("photos" in b) {
      text.push(`Photos (links work for 90 days):`, ...b.photos.map((f) => `- ${f.label ? f.label + ": " : ""}${f.full}`), "");
      html += `<div style="margin:6px 0 4px">` + b.photos.map((f) =>
        `<a href="${esc(f.full)}" style="display:inline-block;margin:0 8px 8px 0;text-decoration:none"><img src="${esc(f.thumb)}" alt="${esc(f.label || "Photo from the visit")}" width="160" style="display:block;width:160px;height:auto;border-radius:6px;border:0"></a>`).join("") +
        `</div><p style="color:#5b665f;font-size:12px;margin:0 0 14px">Select a photo to open it full size. Photo links work for 90 days.</p>`;
    } else {
      text.push(`${b.button.label}: ${b.button.url}`, "");
      html += `<p style="margin:22px 0"><a href="${esc(b.button.url)}" style="background:#234a3d;color:#f4eddf;padding:12px 20px;border-radius:6px;text-decoration:none;display:inline-block">${esc(b.button.label)}</a></p>`;
    }
  }
  text.push(...foot.lines, ...(foot.link ? [`${foot.link.label}: ${foot.link.url}`] : []));
  html += `<p style="color:#5b665f;font-size:13px;line-height:1.5;margin:26px 0 0;border-top:1px solid #e3ddd0;padding-top:14px">${foot.lines.map(esc).join("<br>")}` +
    (foot.link ? `<br><a href="${esc(foot.link.url)}" style="color:#5b665f">${esc(foot.link.label)}</a>` : "") + `</p></div></div>`;
  return { subject: oneLine(subject, 180), html, text: text.join("\n") };
}

/** Email goes out only for a company with a card on file (or early access), so a free sign-up can't be used to send it. */
export async function paying(db: any, orgId: string): Promise<boolean> {
  const b = (await rows(db.from("org_billing").select("exempt,stripe_subscription_id").eq("org_id", orgId).limit(1)))[0];
  return !!b && (b.exempt === true || !!b.stripe_subscription_id);
}

/* ---------- invites ---------- */
const ROLE_NAME: Record<string, string> = { admin: "Admin", manager: "Manager", staff: "Field staff", viewer: "Viewer", owner: "Owner", owner_viewer: "Owner (view only)" };

export function inviteMail(o: { company: string; inviter: string; email: string; role: string; base: string; profile?: unknown }): Mail {
  const say = sayFor(o.profile);
  const company = oneLine(o.company, 80);
  const owner = o.role === "owner" || o.role === "owner_viewer";
  return layout(`${company} invited you to Steadwell`, `Join ${company} on Steadwell`, [
    { p: owner
      ? say`${o.inviter} invited you to see the inspections and work on your property. Owner sign-ins are free.`
      : `${o.inviter} invited you to join ${company} as ${ROLE_NAME[o.role] || "a team member"} on Steadwell for Property Managers.` },
    { p: `Open Steadwell and create an account with ${o.email}, or sign in if you already have one with that address. You join ${company} once the address is confirmed.` },
    { button: { label: "Open Steadwell", url: `${o.base}/app` } },
  ], { lines: [`Sent by Steadwell for ${company}. Reply to reach ${o.inviter}.`, "Not expecting this? Ignore it. Nothing happens unless you sign up or sign in."] });
}

/* ---------- owner emails ---------- */
export function recipients(client: Row): string[] {
  const all = [client.email, ...(Array.isArray(client.report_emails) ? client.report_emails : [])]
    .map((e) => String(e || "").trim().toLowerCase()).filter(isEmail);
  return Array.from(new Set(all)).slice(0, 10);
}

async function stopRow(db: any, orgId: string, email: string): Promise<Row> {
  const find = async () => (await rows(db.from("org_mail_stops").select("token,stopped_at").eq("org_id", orgId).eq("email", email).limit(1)))[0];
  let row = await find();
  if (row) return row;
  const { error } = await db.from("org_mail_stops").insert({ org_id: orgId, email });
  if (error && error.code !== "23505") throw new Error(error.message || "could not prepare the stop link");
  row = await find();
  if (!row) throw new Error("could not prepare the stop link");
  return row;
}

async function replyFor(db: any, org: Row): Promise<string | undefined> {
  if (isEmail(org.email)) return org.email;
  try {
    const { data } = await db.auth.admin.getUserById(org.account_holder);
    return isEmail(data?.user?.email) ? data.user.email : undefined;
  } catch { return undefined; }
}

const longDay = (d: string | Date) => new Date(d).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "America/New_York" });
const shortDay = (d: string | Date) => new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });
const propName = (p: Row, say: Say) => oneLine(p?.name || p?.address || say("your property"), 80);
const itemsOf = (v: Row): Row[] => (Array.isArray(v.items) ? v.items : []);
const taskMoney = (t: Row) => Math.max(Number(t.cost) || 0, Number(t.org_parts_cost) || 0);

async function photoBlock(ctx: Ctx, visits: Row[], seconds: number): Promise<Block | null> {
  const found: { thumb: string; path: string; label: string; issue: boolean }[] = [];
  for (const v of visits) for (const i of itemsOf(v)) for (const f of (Array.isArray(i.photos) ? i.photos : [])) {
    if (f?.path) found.push({ path: f.path, thumb: f.thumb || f.path, label: oneLine(i.label, 80), issue: i.result === "issue" });
  }
  // Only files stored under these visits' own properties, problems first.
  const own = found.filter((f) => visits.some((v) => { const base = `${v.org_id}/${v.property_id}/`; return f.path.startsWith(base) && f.thumb.startsWith(base) && !f.path.includes("..") && !f.thumb.includes(".."); }))
    .sort((a, b) => Number(b.issue) - Number(a.issue)).slice(0, PHOTO_MAX);
  if (!own.length) return null;
  const { data, error } = await ctx.db.storage.from(PHOTO_BUCKET).createSignedUrls(own.flatMap((f) => [f.thumb, f.path]), seconds);
  if (error || !data) return null;
  const url: Record<string, string> = {};
  for (const d of data as Row[]) if (d.signedUrl) url[d.path] = d.signedUrl;
  const list = own.filter((f) => url[f.thumb] && url[f.path]).map((f) => ({ thumb: url[f.thumb], full: url[f.path], label: f.label }));
  return list.length ? { photos: list } : null;
}

function visitSummary(v: Row): string {
  const items = itemsOf(v);
  const ok = items.filter((i) => i.result === "ok").length;
  const issues = items.filter((i) => i.result === "issue").length;
  const na = items.filter((i) => i.result === "na").length;
  return `${plural(items.length, "item")} checked: ${ok} OK, ${issues} to look at${na ? `, ${na} not applicable` : ""}.`;
}
const issueList = (v: Row, where?: string) => itemsOf(v).filter((i) => i.result === "issue")
  .map((i) => ({ head: oneLine(i.label, 120), note: String(i.note || "").trim().slice(0, 600) || undefined, tag: where }));

export type Content = { subject: string; heading: string; blocks: Block[] };

export async function visitContent(ctx: Ctx, org: Row, client: Row, property: Row, visit: Row, seconds = 90 * 86400): Promise<Content> {
  const company = oneLine(org.name, 80);
  const say = sayFor(org.org_profile);
  const tasks = await rows(ctx.db.from("tasks").select("id,title,org_stage,cost,org_parts_cost,org_visit_id").eq("property_id", property.id)
    .in("org_stage", OPEN).limit(200));
  const waiting = tasks.filter((t) => t.org_stage === "awaiting_approval");
  const fromVisit = tasks.filter((t) => t.org_visit_id === visit.id && t.org_stage !== "awaiting_approval");
  const issues = issueList(visit);
  const blocks: Block[] = [
    { p: `${company} finished ${oneLine(visit.checklist_name || say("an inspection"), 80)} at ${propName(property, say)}${property.address && property.name ? ` (${oneLine(property.address, 120)})` : ""} on ${longDay(visit.finished_at || visit.started_at)}.` },
    { p: visitSummary(visit) },
  ];
  if (issues.length) blocks.push({ h: "To look at" }, { list: issues });
  if (String(visit.notes || "").trim()) blocks.push({ h: "Notes" }, { p: String(visit.notes).trim().slice(0, 1500) });
  if (client.report_photos) { const ph = await photoBlock(ctx, [visit], seconds); if (ph) blocks.push({ h: "Photos" }, ph); }
  if (fromVisit.length) blocks.push({ h: "Work opened from this visit" }, { list: fromVisit.map((t) => ({ head: oneLine(t.title, 120) })) });
  if (waiting.length) blocks.push({ h: "Waiting for your OK" }, { list: waiting.map((t) => ({ head: oneLine(t.title, 120), tag: taskMoney(t) ? money(taskMoney(t)) : undefined })) });
  return { subject: `Visit report for ${propName(property, say)}, ${shortDay(visit.finished_at || visit.started_at)}`, heading: `Visit report: ${propName(property, say)}`, blocks };
}

/* ---------- weekly and monthly ---------- */
function etParts(d: Date): { y: number; m: number; d: number; h: number } {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(d)) p[x.type] = x.value;
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), h: Number(p.hour) };
}
/** Midnight in Florida for a calendar date (days and months may run over; they roll). */
export function etMidnight(y: number, m: number, d: number): Date {
  const guess = new Date(Date.UTC(y, m - 1, d, 5));
  return new Date(guess.getTime() - etParts(guess).h * 3600000);
}
export function period(kind: "weekly" | "monthly", now: Date): { start: Date; end: Date; key: string; label: string } {
  const t = etParts(now);
  if (kind === "weekly") {
    const back = (new Date(Date.UTC(t.y, t.m - 1, t.d)).getUTCDay() + 6) % 7;   // days since Monday
    const start = etMidnight(t.y, t.m, t.d - back - 7), end = etMidnight(t.y, t.m, t.d - back);
    const s = etParts(start);
    return { start, end, key: `${s.y}-${String(s.m).padStart(2, "0")}-${String(s.d).padStart(2, "0")}`, label: `${shortDay(start)} to ${shortDay(new Date(end.getTime() - DAY / 2))}` };
  }
  const start = etMidnight(t.y, t.m - 1, 1), end = etMidnight(t.y, t.m, 1);
  const s = etParts(start);
  return { start, end, key: `${s.y}-${String(s.m).padStart(2, "0")}`, label: start.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "America/New_York" }) };
}

export async function digestContent(ctx: Ctx, org: Row, client: Row, properties: Row[], kind: "weekly" | "monthly", seconds = 90 * 86400): Promise<Content | null> {
  const per = period(kind, nowOf(ctx));
  const ids = properties.map((p) => p.id);
  if (!ids.length) return null;
  const byId: Record<string, Row> = {};
  for (const p of properties) byId[p.id] = p;
  const visits = await rows(ctx.db.from("org_visits").select("id,org_id,property_id,checklist_name,finished_at,started_at,items,notes")
    .eq("org_id", org.id).eq("status", "done").in("property_id", ids).gte("finished_at", per.start.toISOString()).lt("finished_at", per.end.toISOString())
    .order("finished_at").limit(100));
  const done = await rows(ctx.db.from("tasks").select("id,property_id,title,org_stage,org_completed_at").in("property_id", ids).in("org_stage", ["done", "closed"])
    .gte("org_completed_at", per.start.toISOString()).lt("org_completed_at", per.end.toISOString()).limit(200));
  const open = await rows(ctx.db.from("tasks").select("id,property_id,title,org_stage,cost,org_parts_cost").in("property_id", ids).in("org_stage", OPEN).limit(300));
  const waiting = open.filter((t) => t.org_stage === "awaiting_approval");
  if (!visits.length && !done.length && !waiting.length) return null;   // nothing happened: no email
  const company = oneLine(org.name, 80);
  const say = sayFor(org.org_profile);
  const many = properties.length > 1;
  const where = (id: string) => (many ? propName(byId[id], say) : undefined);
  const blocks: Block[] = [{ p: `Here is what happened with ${company}, ${per.label}: ${plural(visits.length, "visit")}, ${plural(done.length, "job")} finished, ${open.length} open.` }];
  if (visits.length) {
    blocks.push({ h: "Visits" }, { list: visits.map((v) => ({ head: `${many ? propName(byId[v.property_id], say) + ": " : ""}${oneLine(v.checklist_name || say("Inspection"), 80)}`, tag: shortDay(v.finished_at), note: visitSummary(v) })) });
    const issues = visits.flatMap((v) => issueList(v, where(v.property_id))).slice(0, 25);
    if (issues.length) blocks.push({ h: "To look at" }, { list: issues });
    if (client.report_photos) { const ph = await photoBlock(ctx, visits.slice().reverse(), seconds); if (ph) blocks.push({ h: "Photos" }, ph); }
  }
  if (done.length) blocks.push({ h: "Work finished" }, { list: done.slice(0, 40).map((t) => ({ head: oneLine(t.title, 120), tag: where(t.property_id) })) });
  if (waiting.length) blocks.push({ h: "Waiting for your OK" }, { list: waiting.slice(0, 20).map((t) => ({ head: oneLine(t.title, 120), tag: [where(t.property_id), taskMoney(t) ? money(taskMoney(t)) : ""].filter(Boolean).join(", ") || undefined })) });
  const word = kind === "weekly" ? "Weekly" : "Monthly";
  return { subject: `${word} update from ${company}, ${per.label}`, heading: `${word} update, ${per.label}`, blocks };
}

export function ownerMail(ctx: Ctx, org: Row, content: Content, stopToken: string | null): Mail {
  const company = oneLine(org.name, 80);
  const base = ctx.base || appBase();
  return layout(content.subject, content.heading, [
    ...content.blocks,
    { p: sayFor(org.org_profile)("If you have an owner sign-in, the full record is there. Approvals are made there too.") },
    { button: { label: "Sign in", url: `${base}/app` } },
  ], {
    lines: [`Sent by Steadwell for ${company}. Reply to this email to reach ${company}.`],
    link: stopToken ? { label: "Stop these emails", url: `${base}/stop-emails/${stopToken}` } : undefined,
  });
}

/** Sends one report to everyone on the client, once each. */
async function sendToClient(ctx: Ctx, org: Row, client: Row, content: Content, kind: string, ref: string): Promise<{ sent: string[]; failed: number; stopped: number; already: number }> {
  const out = { sent: [] as string[], failed: 0, stopped: 0, already: 0 };
  let used = (await sentSince(ctx, org.id, ["visit", "weekly", "monthly"], DAY)).length;
  const replyTo = await replyFor(ctx.db, org);
  for (const email of recipients(client)) {
    if (used >= DAILY_CAP) break;
    const stop = await stopRow(ctx.db, org.id, email);
    if (stop.stopped_at) { out.stopped++; continue; }
    const row = { org_id: org.id, client_id: client.id, kind, ref, email, sent_at: nowOf(ctx).toISOString() };
    if (!(await claim(ctx.db, row))) { out.already++; continue; }
    const mail = ownerMail(ctx, org, content, stop.token);
    const ok = await deliver(ctx, { to: email, mail, company: org.name, replyTo, headers: { "List-Unsubscribe": `<${ctx.base || appBase()}/stop-emails/${stop.token}>` } });
    if (ok) { out.sent.push(email); used++; } else { out.failed++; await unclaim(ctx.db, row); }
  }
  return out;
}

export const ORG_COLS = "id,name,email,account_holder,status,owner_emails_at,org_profile";
export const CLIENT_COLS = "id,org_id,name,email,report_pref,report_photos,report_emails,archived_at";
export const PROPERTY_COLS = "id,org_id,org_client_id,name,address,org_archived_at";
export const VISIT_COLS = "id,org_id,property_id,checklist_name,status,started_at,finished_at,items,notes,issue_count";
export async function one(db: any, table: string, cols: string, id: string): Promise<Row | null> {
  return (await rows(db.from(table).select(cols).eq("id", id).limit(1)))[0] || null;
}

/** The email for one finished inspection, if the company and the client want it. Safe to call twice. */
export async function sendVisit(ctx: Ctx, visitId: string): Promise<{ ok: boolean; reason?: string; sent: string[]; failed?: number }> {
  const no = (reason: string) => ({ ok: true, reason, sent: [] as string[] });
  const visit = await one(ctx.db, "org_visits", VISIT_COLS, visitId);
  if (!visit || visit.status !== "done") return no("not_finished");
  const org = await one(ctx.db, "organizations", ORG_COLS, visit.org_id);
  if (!org?.owner_emails_at) return no("off");
  if (!SENDING.includes(org.status) || !(await paying(ctx.db, org.id))) return no("account");
  const finished = new Date(visit.finished_at || visit.started_at).getTime();
  if (finished < new Date(org.owner_emails_at).getTime() || finished < nowOf(ctx).getTime() - 3 * DAY) return no("old");
  const property = await one(ctx.db, "profiles", PROPERTY_COLS, visit.property_id);
  if (!property || property.org_id !== org.id || property.org_archived_at || !property.org_client_id) return no("no_client");
  const client = await one(ctx.db, "org_clients", CLIENT_COLS, property.org_client_id);
  if (!client || client.org_id !== org.id || client.archived_at) return no("no_client");
  if (client.report_pref !== "every_visit" && client.report_pref !== "issues_only") return no("not_per_visit");
  if (client.report_pref === "issues_only" && !itemsOf(visit).some((i) => i.result === "issue")) return no("no_issues");
  if (!recipients(client).length) return no("no_email");
  const content = await visitContent(ctx, org, client, property, visit);
  const r = await sendToClient(ctx, org, client, content, "visit", visit.id);
  if (!r.sent.length && r.failed) return { ok: false, reason: "failed", sent: [], failed: r.failed };
  return { ok: true, sent: r.sent, failed: r.failed, ...(r.sent.length ? {} : { reason: r.already ? "already" : r.stopped ? "stopped" : "limit" }) };
}

/** The daily pass: weekly and monthly emails that are due, and any visit email that did not go out at the time. */
export async function runOwnerReports(ctx: Ctx): Promise<{ visit: number; weekly: number; monthly: number; failed: number }> {
  const out = { visit: 0, weekly: 0, monthly: 0, failed: 0 };
  const orgs = await rows(ctx.db.from("organizations").select(ORG_COLS).not("owner_emails_at", "is", null).in("status", SENDING).limit(500));
  for (const org of orgs) {
    try {
      if (!(await paying(ctx.db, org.id))) continue;
      const since = new Date(Math.max(new Date(org.owner_emails_at).getTime(), nowOf(ctx).getTime() - 3 * DAY)).toISOString();
      const recent = await rows(ctx.db.from("org_visits").select("id").eq("org_id", org.id).eq("status", "done").gte("finished_at", since).limit(100));
      for (const v of recent) { const r = await sendVisit(ctx, v.id); out.visit += r.sent.length; out.failed += r.failed || 0; }
      const clients = await rows(ctx.db.from("org_clients").select(CLIENT_COLS).eq("org_id", org.id).in("report_pref", ["weekly", "monthly"]).is("archived_at", null).limit(1000));
      for (const client of clients) {
        const kind = client.report_pref as "weekly" | "monthly";
        const per = period(kind, nowOf(ctx));
        if (per.end.getTime() <= new Date(org.owner_emails_at).getTime() || !recipients(client).length) continue;
        const ref = `${client.id}:${per.key}`;
        const prior = await rows(ctx.db.from("org_mail_log").select("email").eq("org_id", org.id).eq("kind", kind).eq("ref", ref).limit(20));
        if (recipients(client).every((e) => prior.some((p) => p.email === e))) continue;
        const properties = await rows(ctx.db.from("profiles").select(PROPERTY_COLS).eq("org_id", org.id).eq("org_client_id", client.id).is("org_archived_at", null).limit(500));
        const content = await digestContent(ctx, org, client, properties, kind);
        if (!content) continue;
        const r = await sendToClient(ctx, org, client, content, kind, ref);
        out[kind] += r.sent.length; out.failed += r.failed;
      }
    } catch (e) { out.failed++; console.error("owner reports", org.id, String((e as Error)?.message || e).slice(0, 200)); }
  }
  return out;
}
