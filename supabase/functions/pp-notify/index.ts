// Pantry Pal: tell the other phones in a household that something was added to the grocery list.
// POST {"code":"XXXX-XXXX-XXXX","from":"<this phone's id>","body":"Chase added milk to the list"}
//   -> {ok:true, sent:n, gone:["<phone id>", ...]}   (gone = phones whose notification sign-up has expired)
// GET  -> {ok:true, ready:true|false, key:"<Web Push public key>"}
// Each phone that turns on notifications stores its Web Push sign-up as the household record cfg/push:<phone id>.
// This function reads those records with the household code (the same way the phones sync), so only someone
// who has the code can notify that household, and the text goes only to that household's phones.
// Keys: the Web Push (VAPID) key pair is derived from the project's own server secret, so there is nothing to set up
// and no key in the repo. Set VAPID_PRIVATE_KEY (base64url) to override. Phones fetch the public key with GET.
import webpush from "npm:web-push@3.6.7";
import { createECDH, createHmac } from "node:crypto";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-client-info",
};
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { ...CORS, "Content-Type": "application/json" } });

const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function vapid(): [string, string] {
  try {
    const set = Deno.env.get("VAPID_PRIVATE_KEY");
    const seed = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_DB_URL") || "";
    if (!set && !seed) return ["", ""];
    const priv = set ? Uint8Array.from(atob(set.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))
      : new Uint8Array(createHmac("sha256", seed).update("pantrypal-web-push-v1").digest());
    const e = createECDH("prime256v1");
    e.setPrivateKey(priv);
    return [b64u(new Uint8Array(e.getPublicKey())), b64u(priv)];
  } catch { return ["", ""]; }
}
const [PUB, PRIV] = vapid();
const SB = Deno.env.get("SUPABASE_URL") || "";
// the same public key the app itself uses to sync
const ANON = "sb_publishable_L_s6BpD9F9skqzSmdvS8Ig_HcvCXfTJ";
if (PUB && PRIV) webpush.setVapidDetails("https://chasemonteiro.github.io/pantry-pal/", PUB, PRIV);

type Row = { coll: string; id: string; data: { v?: unknown } | null; del: boolean; rev: number };

async function pushRecords(code: string): Promise<Row[]> {
  const out: Row[] = [];
  let since = 0;
  for (let g = 0; g < 20; g++) {
    const r = await fetch(`${SB}/rest/v1/rpc/pp_pull`, {
      method: "POST",
      headers: { apikey: ANON, "Content-Type": "application/json" },
      body: JSON.stringify({ p_code: code, p_since: since, p_limit: 500 }),
    });
    if (!r.ok) throw new Error(r.status === 401 || /unknown household/.test(await r.text()) ? "unknown household" : "server " + r.status);
    const rows = (await r.json()) as Row[];
    for (const x of rows) if (x.coll === "cfg" && x.id.startsWith("push:")) out.push(x);
    if (rows.length < 500) break;
    since = rows[rows.length - 1].rev;
  }
  // newest record per phone wins (rows come in change order)
  const by = new Map<string, Row>();
  for (const x of out) by.set(x.id, x);
  return [...by.values()].filter((x) => !x.del && x.data && x.data.v);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method === "GET") return json({ ok: true, ready: !!(PUB && PRIV && SB), key: PUB });
  if (req.method !== "POST") return json({ ok: false, error: "POST only" });
  let p: { code?: string; from?: string; body?: string; title?: string };
  try { p = JSON.parse(await req.text()); } catch { return json({ ok: false, error: "bad request" }); }
  const code = String(p.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/(.{4})(?=.)/g, "$1-");
  if (code.replace(/-/g, "").length !== 12) return json({ ok: false, error: "bad code" });
  if (!PUB || !PRIV) return json({ ok: false, error: "not set up" });
  const from = String(p.from || "").slice(0, 40);
  const body = String(p.body || "").slice(0, 180);
  const title = String(p.title || "Pantry Pal").slice(0, 60);
  if (!body) return json({ ok: false, error: "nothing to send" });
  let recs: Row[];
  try { recs = await pushRecords(code); } catch (e) { return json({ ok: false, error: String((e as Error).message) }); }
  let sent = 0;
  const gone: string[] = [];
  await Promise.all(recs.filter((x) => x.id !== "push:" + from).map(async (x) => {
    try {
      const sub = typeof x.data!.v === "string" ? JSON.parse(x.data!.v as string) : x.data!.v;
      if (!sub || typeof sub.endpoint !== "string" || !/^https:\/\//.test(sub.endpoint)) return;
      await webpush.sendNotification(sub, JSON.stringify({ title, body, tag: "list", url: "./?tab=list" }), { TTL: 6 * 3600, urgency: "normal" });
      sent++;
    } catch (e) {
      const s = (e as { statusCode?: number }).statusCode;
      if (s === 404 || s === 410) gone.push(x.id.slice(5));
    }
  }));
  return json({ ok: true, sent, gone });
});
