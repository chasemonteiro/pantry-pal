// Pantry Pal: read a recipe from a web page link.
// POST {"url":"https://..."} -> {ok:true, recipe:{name, serves, ingredients[], steps[], image, time, meal, description, src}}
// GET  ?url=<link> works the same as POST (handy for testing)
// GET  ?img=<https url>      -> the recipe photo bytes (so the app can save it; many photo hosts block browser downloads)
// Most recipe sites embed schema.org Recipe data as JSON-LD; we read that and return only the recipe fields,
// never the page itself. No database access.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-client-info",
};
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const MAX_HTML = 4_000_000, MAX_IMG = 8_000_000;

const json = (body: unknown, _status = 200) =>
  new Response(JSON.stringify(body), { status: 200, headers: { ...CORS, "Content-Type": "application/json" } });

function safeUrl(raw: string): URL | null {
  let u: URL;
  try { u = new URL(String(raw || "").trim()); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== "80" && u.port !== "443") return null;
  const h = u.hostname.toLowerCase();
  if (!h.includes(".") || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".supabase.co")) return null;
  if (/^[\d.]+$/.test(h) || h.includes(":") || h.startsWith("[")) return null; // no raw IPs
  return u;
}

async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const reader = res.body!.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) { reader.cancel(); throw new Error("too big"); }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function get(u: URL, accept: string): Promise<Response> {
  // follow redirects by hand so every hop is checked
  let cur = u;
  for (let i = 0; i < 5; i++) {
    const res = await fetch(cur, { redirect: "manual", headers: { "User-Agent": UA, "Accept": accept, "Accept-Language": "en-US,en;q=0.9" }, signal: AbortSignal.timeout(12000) });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      const next = safeUrl(new URL(res.headers.get("location")!, cur).href);
      if (!next) throw new Error("bad redirect");
      cur = next;
      continue;
    }
    return res;
  }
  throw new Error("too many redirects");
}

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", frac12: "½", frac14: "¼", frac34: "¾", deg: "°", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…", eacute: "é", egrave: "è", ntilde: "ñ", reg: "®", trade: "™", copy: "©", times: "×" };
function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e) => {
    if (e[0] === "#") { const c = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return isFinite(c) ? String.fromCodePoint(c) : m; }
    return ENT[e.toLowerCase()] ?? m;
  });
}
function clean(s: unknown): string {
  if (s == null) return "";
  let t = String(s);
  for (let i = 0; i < 2; i++) t = decode(t.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " "));
  return t.replace(/[ \t\u00a0]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}
const one = (s: unknown) => clean(s).replace(/\s*\n\s*/g, " ");

function isRecipe(o: any): boolean {
  const t = o && o["@type"];
  return Array.isArray(t) ? t.some((x) => String(x).toLowerCase() === "recipe") : String(t || "").toLowerCase() === "recipe";
}
function findRecipe(node: any, depth = 0): any {
  if (!node || typeof node !== "object" || depth > 8) return null;
  if (Array.isArray(node)) { for (const x of node) { const r = findRecipe(x, depth + 1); if (r) return r; } return null; }
  if (isRecipe(node)) return node;
  for (const k of ["@graph", "mainEntity", "mainEntityOfPage", "itemListElement", "item"]) {
    const r = findRecipe(node[k], depth + 1);
    if (r) return r;
  }
  return null;
}

function steps(x: any, out: string[] = [], depth = 0): string[] {
  if (x == null || depth > 6) return out;
  if (typeof x === "string") { clean(x).split(/\n+/).map((s) => s.trim()).filter(Boolean).forEach((s) => out.push(s)); return out; }
  if (Array.isArray(x)) { x.forEach((y) => steps(y, out, depth + 1)); return out; }
  if (typeof x === "object") {
    const t = String(x["@type"] || "");
    if (/HowToSection/i.test(t) || (x.itemListElement && !x.text)) {
      if (x.name) out.push(one(x.name).replace(/:?$/, ":"));
      return steps(x.itemListElement, out, depth + 1);
    }
    const s = one(x.text || x.name || x.description || "");
    if (s) out.push(s);
  }
  return out;
}

function image(x: any): string {
  if (!x) return "";
  if (typeof x === "string") return x;
  if (Array.isArray(x)) {
    // prefer the widest listed image
    const all = x.map((y) => ({ u: image(y), w: Number((y && y.width) || 0) })).filter((y) => y.u);
    all.sort((a, b) => b.w - a.w);
    return all[0]?.u || "";
  }
  return String(x.url || x.contentUrl || x["@id"] || "");
}

function minutes(iso: unknown): number {
  const m = String(iso || "").match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?/i);
  if (!m) return 0;
  return (+(m[1] || 0)) * 1440 + (+(m[2] || 0)) * 60 + (+(m[3] || 0));
}

function serves(y: unknown): string {
  const vals = (Array.isArray(y) ? y : [y]).map((v) => one(v)).filter(Boolean);
  for (const v of vals) { const m = v.match(/\d+/); if (m) return m[0]; }
  return "";
}

function meal(r: any): string {
  const t = [r.recipeCategory, r.keywords, r.name].flat().map((x) => one(x)).join(" ").toLowerCase();
  if (/breakfast|brunch|pancake|waffle|oatmeal|granola|omelet|frittata/.test(t)) return "Breakfast";
  if (/dessert|cookie|cake|brownie|pie\b|tart|pudding|ice cream|sweet/.test(t)) return "Dessert";
  if (/snack|appetizer|dip\b|bites/.test(t)) return "Snack";
  if (/lunch|sandwich|salad|wrap\b/.test(t)) return "Lunch";
  if (/dinner|main|entree|entrée|supper/.test(t)) return "Dinner";
  return "";
}

function meta(html: string, prop: string): string {
  const re = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*>`, "i");
  const tag = html.match(re)?.[0];
  return tag ? decode(tag.match(/content=["']([^"']*)["']/i)?.[1] || "") : "";
}

function parse(html: string, page: URL) {
  const blocks = [...html.matchAll(/<script[^>]*type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  let r: any = null;
  for (const b of blocks) {
    let data: any;
    const txt = b.trim().replace(/^<!\[CDATA\[|\]\]>$/g, "");
    try { data = JSON.parse(txt); } catch {
      try { data = JSON.parse(txt.replace(/[\u0000-\u001f]+/g, " ")); } catch { continue; }
    }
    r = findRecipe(data);
    if (r) break;
  }
  const abs = (u: string) => { try { return u ? new URL(u, page).href : ""; } catch { return ""; } };
  if (!r) {
    const title = one(meta(html, "og:title") || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "");
    return { found: false, name: title, image: abs(meta(html, "og:image")) };
  }
  const ing = (r.recipeIngredient || r.ingredients || []) as unknown;
  return {
    found: true,
    name: one(r.name || r.headline || meta(html, "og:title")),
    description: one(r.description).slice(0, 400),
    serves: serves(r.recipeYield ?? r.yield),
    ingredients: (Array.isArray(ing) ? ing : [ing]).map(one).filter(Boolean).slice(0, 80),
    steps: steps(r.recipeInstructions).slice(0, 60),
    image: abs(image(r.image) || meta(html, "og:image")),
    time: minutes(r.totalTime) || (minutes(r.prepTime) + minutes(r.cookTime)),
    meal: meal(r),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const q = new URL(req.url).searchParams;
    if (req.method === "GET" && q.get("img")) {
      const u = safeUrl(q.get("img")!);
      if (!u) return json({ ok: false, error: "bad link" }, 400);
      const res = await get(u, "image/avif,image/webp,image/jpeg,image/png,image/*");
      const type = res.headers.get("content-type") || "";
      if (!res.ok || !/^image\//i.test(type) || /svg/i.test(type)) return json({ ok: false, error: "not an image" }, 400);
      const bytes = await readCapped(res, MAX_IMG);
      return new Response(bytes as BodyInit, { headers: { ...CORS, "Content-Type": type, "Cache-Control": "public, max-age=86400" } });
    }
    let link = q.get("url") || "";
    if (req.method === "POST") { try { link = JSON.parse(await req.text()).url || link; } catch { /* fall through */ } }
    else if (req.method !== "GET") return json({ ok: false, error: "use POST" }, 405);
    const u = safeUrl(link);
    if (!u) return json({ ok: false, error: "That doesn’t look like a web link." }, 400);
    let res: Response;
    try { res = await get(u, "text/html,application/xhtml+xml"); } catch (e) { return json({ ok: false, error: "Couldn’t reach that website.", detail: String(e) }, 502); }
    if (!res.ok) return json({ ok: false, error: `That website said no (error ${res.status}).` }, 502);
    if (!/html|xml/i.test(res.headers.get("content-type") || "html")) return json({ ok: false, error: "That link isn’t a web page." }, 400);
    let html: string;
    try { html = new TextDecoder().decode(await readCapped(res, MAX_HTML)); } catch { return json({ ok: false, error: "That page is too big to read." }, 502); }
    const page = new URL(res.url || u.href);
    const recipe = parse(html, page);
    return json({ ok: true, recipe: { ...recipe, src: u.href, site: page.hostname.replace(/^www\./, "") } });
  } catch (e) {
    return json({ ok: false, error: "Something went wrong reading that page.", detail: String(e) }, 500);
  }
});
