// purge-deleted-items: the daily clean-up for the 30-day hold on deleted records.
//
// What it does, once a day (pg_cron -> pg_net POST):
//   1. asks the database which held items are due (30 days up, owner's account gone, or restored 2+ days ago),
//   2. for items that were NOT restored: removes the stored files they pointed at, unless anything alive still points at the
//      same file (the database checks every table), then
//   3. removes the held rows. A row is only removed when all of its files were handled; on any failure it stays and is
//      tried again tomorrow. Failures are written to system_alerts.
//
// Restored items: the record is alive again and uses its files, so only the spare copy of the row is removed, never a file.
//
// Calling it: header x-cron-secret must equal the secret PURGE_DELETED_ITEMS_SECRET. Body options (all optional):
//   { "dryRun": true }   list what would happen, change nothing
//   { "limit": 50 }      how many items to look at (1 to 200, default 50)
// An unknown option, or a value of the wrong type, is refused (400) and nothing runs. An empty body is a real run.
// Deploy with --no-verify-jwt (the secret is the protection, as with the other scheduled functions).

export const ALLOWED_BUCKETS = new Set(["expense-files", "home-photos"]);
const KNOWN_OPTIONS = new Set(["dryRun", "limit"]);
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export type FileRef = { bucket: string; path: string };
export type Due = { id: string; table_name: string; restored: boolean; file_refs: FileRef[] | null; reason: string };

export interface Deps {
  due(limit: number): Promise<Due[]>;
  fileInUse(path: string, exceptId: string): Promise<boolean>; // throws when it cannot tell
  removeFile(bucket: string, path: string): Promise<void>;      // throws on failure
  deleteRows(ids: string[]): Promise<number>;
  alert(message: string): Promise<void>;
}

export type Options = { dryRun: boolean; limit: number };

export function parseOptions(body: unknown): { ok: true; options: Options } | { ok: false; error: string } {
  if (body === null || body === undefined) return { ok: true, options: { dryRun: false, limit: DEFAULT_LIMIT } };
  if (typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "body must be a JSON object" };
  const o = body as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!KNOWN_OPTIONS.has(k)) return { ok: false, error: `unknown option: ${k}` };
  let dryRun = false;
  if ("dryRun" in o) {
    if (typeof o.dryRun !== "boolean") return { ok: false, error: "dryRun must be true or false" };
    dryRun = o.dryRun;
  }
  let limit = DEFAULT_LIMIT;
  if ("limit" in o) {
    if (typeof o.limit !== "number" || !Number.isInteger(o.limit) || o.limit < 1 || o.limit > MAX_LIMIT) {
      return { ok: false, error: `limit must be a whole number from 1 to ${MAX_LIMIT}` };
    }
    limit = o.limit;
  }
  return { ok: true, options: { dryRun, limit } };
}

// Only an explicit false means "nobody uses it". Anything else (null, a surprise) keeps the file.
export const inUseFromRpc = (data: unknown): boolean => data !== false;

function safeDecode(p: string): string {
  try { return decodeURIComponent(p); } catch { return p; }
}

export type RowReport = {
  id: string; table: string; reason: string; restored: boolean;
  files: { bucket: string; path: string; action: string }[];
  outcome: string; // "removed" | "kept (will retry)" | "would remove"
};
export type Result = {
  dryRun: boolean; examined: number; rowsRemoved: number; rowsKept: number;
  filesRemoved: number; filesKeptInUse: number; filesSkippedBucket: number; errors: string[];
  rows: RowReport[];
};

export async function runPurge(deps: Deps, opts: Options): Promise<Result> {
  const res: Result = { dryRun: opts.dryRun, examined: 0, rowsRemoved: 0, rowsKept: 0, filesRemoved: 0, filesKeptInUse: 0, filesSkippedBucket: 0, errors: [], rows: [] };
  const due = await deps.due(opts.limit);
  res.examined = due.length;
  const removable: string[] = [];

  for (const item of due) {
    const report: RowReport = { id: item.id, table: item.table_name, reason: item.reason, restored: item.restored, files: [], outcome: "" };
    let failed = false;

    if (!item.restored) {
      const seen = new Set<string>();
      for (const ref of Array.isArray(item.file_refs) ? item.file_refs : []) {
        if (!ref || typeof ref.bucket !== "string" || typeof ref.path !== "string" || !ref.path) continue;
        const key = ref.bucket + "/" + ref.path;
        if (seen.has(key)) continue;
        seen.add(key);

        if (!ALLOWED_BUCKETS.has(ref.bucket)) { res.filesSkippedBucket++; report.files.push({ ...ref, action: "skipped (unknown bucket)" }); continue; }

        const decoded = safeDecode(ref.path);
        try {
          // the same file can appear percent-encoded in a row's text and plain in the ref, so look for both forms
          let inUse = await deps.fileInUse(ref.path, item.id);
          if (!inUse && decoded !== ref.path) inUse = await deps.fileInUse(decoded, item.id);
          if (inUse) { res.filesKeptInUse++; report.files.push({ ...ref, action: "kept (still used)" }); continue; }
          if (opts.dryRun) { report.files.push({ ...ref, action: "would remove" }); continue; }
          await deps.removeFile(ref.bucket, decoded);
          res.filesRemoved++;
          report.files.push({ ...ref, action: "removed" });
        } catch (e) {
          failed = true;
          const msg = `${item.id} ${ref.bucket}/${ref.path}: ${e instanceof Error ? e.message : String(e)}`;
          res.errors.push(msg);
          report.files.push({ ...ref, action: "error" });
          break; // keep the row so the whole item is tried again tomorrow
        }
      }
    }

    if (failed) { res.rowsKept++; report.outcome = "kept (will retry)"; }
    else if (opts.dryRun) { report.outcome = "would remove"; }
    else { removable.push(item.id); report.outcome = "removed"; }
    res.rows.push(report);
  }

  if (!opts.dryRun && removable.length) {
    try {
      res.rowsRemoved = await deps.deleteRows(removable);
      if (res.rowsRemoved < removable.length) res.errors.push(`asked to remove ${removable.length} rows, the database removed ${res.rowsRemoved}`);
    } catch (e) {
      res.errors.push(`removing rows failed: ${e instanceof Error ? e.message : String(e)}`);
      res.rowsKept += removable.length;
      for (const r of res.rows) if (removable.includes(r.id)) r.outcome = "kept (will retry)";
    }
  }

  if (res.errors.length && !opts.dryRun) {
    try { await deps.alert(`purge-deleted-items: ${res.errors.length} problem(s). First: ${res.errors[0]}`.slice(0, 900)); } catch { /* the response still carries them */ }
  }
  return res;
}

function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  const n = Math.max(ea.length, eb.length);
  for (let i = 0; i < n; i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

const JSON_HEADERS = { "Content-Type": "application/json" };
const json = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status, headers: JSON_HEADERS });

export async function handle(req: Request, secret: string, getDeps: () => Deps): Promise<Response> {
  if (req.method !== "POST") return json({ error: "use POST" }, 405);
  const given = req.headers.get("x-cron-secret") || "";
  if (!secret || !timingSafeEqual(given, secret)) return json({ error: "unauthorized" }, 401);

  let body: unknown = null;
  try { const text = await req.text(); body = text.trim() ? JSON.parse(text) : null; } catch { return json({ error: "body is not valid JSON" }, 400); }
  const parsed = parseOptions(body);
  if (!parsed.ok) return json({ error: parsed.error }, 400);

  try {
    const result = await runPurge(getDeps(), parsed.options);
    return json(result);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    try { await getDeps().alert(`purge-deleted-items failed: ${msg}`.slice(0, 900)); } catch { /* ignore */ }
    return json({ error: msg }, 500);
  }
}

// Only start the server when this file is the function itself (tests import it without starting anything).
if (!Deno.env.get("SW_UNIT_TEST")) {
  const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2");
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const realDeps = (): Deps => ({
    async due(limit) {
      const { data, error } = await sb.rpc("sw_deleted_items_due", { p_limit: limit });
      if (error) throw new Error("sw_deleted_items_due: " + error.message);
      return (data || []) as Due[];
    },
    async fileInUse(path, exceptId) {
      const { data, error } = await sb.rpc("sw_file_in_use", { p_path: path, p_except: exceptId });
      if (error) throw new Error("sw_file_in_use: " + error.message);
      return inUseFromRpc(data);
    },
    async removeFile(bucket, path) {
      const { error } = await sb.storage.from(bucket).remove([path]);
      if (error) throw new Error("storage remove: " + error.message);
    },
    async deleteRows(ids) {
      const { data, error } = await sb.rpc("sw_delete_held_items", { p_ids: ids });
      if (error) throw new Error("sw_delete_held_items: " + error.message);
      return Number(data) || 0;
    },
    async alert(message) {
      await sb.from("system_alerts").insert({ source: "purge-deleted-items", message });
    },
  });
  Deno.serve((req) => handle(req, Deno.env.get("PURGE_DELETED_ITEMS_SECRET") || "", realDeps));
}
