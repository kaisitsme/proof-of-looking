// Proof of Looking: a sealed, append-only log of what official safety sources returned, and when.
//   node recorder.mjs run      check every source in watches.json and add the answers to log/log.jsonl
//   node recorder.mjs verify   recompute every seal and report the first broken entry, if any
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DAY = 864e5, OVERLAP_DAYS = 45, FIRST = "0".repeat(64);
const sha = x => createHash("sha256").update(x).digest("hex");
const iso = t => new Date(t).toISOString().slice(0, 10);
const canon = o => Array.isArray(o) ? `[${o.map(canon)}]` : o && typeof o === "object"
  ? `{${Object.keys(o).sort().filter(k => o[k] !== undefined).map(k => JSON.stringify(k) + ":" + canon(o[k]))}}` : JSON.stringify(o);

// ---------- reading the sources ----------
let cache = new Map();                                   // one large file can serve every watch in a run
async function get(url, f, ms = 60000, tries = 4) {
  if (cache.has(url)) return cache.get(url);
  let why;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await f(url, { signal: AbortSignal.timeout(ms), headers: { "user-agent": "proof-of-looking/1.0" } });
      const body = await r.text();
      if (r.status < 500 && r.status !== 429) { const v = { status: r.status, body }; cache.set(url, v); return v; }
      why = "HTTP " + r.status;
    } catch (e) { why = e.name === "TimeoutError" ? "no answer in time" : String(e.cause?.code || e.message); }
    if (i < tries - 1) await new Promise(r => setTimeout(r, f === fetch ? 3000 * 3 ** i : 1));
  }
  throw new Error(why);
}
const json = r => { try { return JSON.parse(r.body); } catch { throw new Error("unreadable answer, HTTP " + r.status); } };
const compact = s => s.replaceAll("-", "");

async function fda(kind, code, period, toItem, f) {
  const base = `https://api.fda.gov/device/${kind}.json?search=`, url = `${base}${code}+AND+${period.q}&sort=${period.field}:desc&limit=${period.limit}`;
  const r = await get(url, f, 120000), d = json(r);
  if (r.status === 404 && d.error?.code === "NOT_FOUND") {    // the source says "no matches": trust it only if the same period holds records for other products
    const all = json(await get(`${base}${period.q}&limit=1`, f, 120000)).meta?.results?.total;
    if (!all) throw new Error("source returned nothing for any product");
    return { url, body: r.body, total: 0, examined: all, items: [] };
  }
  if (r.status !== 200 || !d.meta?.results) throw new Error("HTTP " + r.status);
  return { url, body: r.body, asOf: d.meta.last_updated, total: d.meta.results.total, items: d.results.map(toItem) };
}

export const SOURCES = {
  fda_events: { name: "FDA incident reports (MAUDE)", by: "code", async read(w, f) {
    const code = `device.device_report_product_code:${w.code}`, q = `date_received:[${compact(w.since)}+TO+${compact(w.until)}]`;
    const out = await fda("event", code, { q, field: "date_received", limit: 100 }, x => ({ id: String(x.mdr_report_key), title: `${x.event_type || "Report"}: ${x.device?.[0]?.brand_name || "unnamed device"}`, date: x.date_received }), f);
    if (out.total) { const c = json(await get(`https://api.fda.gov/device/event.json?search=${code}+AND+${q}&count=event_type.exact`, f)); if (c.results) out.byType = Object.fromEntries(c.results.map(x => [x.term || "Not stated", x.count])); }
    return out; } },
  fda_recalls: { name: "FDA recalls", by: "code", read: (w, f) => fda("recall", `product_code:${w.code}`, { q: `event_date_posted:[${w.since}+TO+${w.until}]`, field: "event_date_posted", limit: 25 },
    x => ({ id: String(x.product_res_number || x.cfres_id), title: `${x.recalling_firm || "Unknown firm"}: ${(x.product_description || "").slice(0, 110)}`, date: x.event_date_posted }), f) },
  mhra: { name: "UK safety notices (MHRA)", by: "terms", async read(w, f) {
    const base = `https://www.gov.uk/api/search.json?filter_format=medical_safety_alert&filter_public_timestamp=from:${w.since},to:${w.until}`, items = []; let body = "";
    const all = json(await get(base + "&count=0", f)).total; if (!all) throw new Error("source returned no notices at all for the period");
    for (const t of w.terms) { const r = await get(`${base}&q=${encodeURIComponent(`"${t}"`)}&order=-public_timestamp&count=100&fields=title,public_timestamp,link`, f), d = json(r);
      if (!Array.isArray(d.results)) throw new Error("HTTP " + r.status); body += r.body;
      for (const x of d.results) if (!items.some(i => i.id === x.link)) items.push({ id: x.link, title: x.title, date: x.public_timestamp.slice(0, 10) }); }
    return { url: base, body, examined: all, total: items.length, items }; } },
  health_canada: { name: "Canadian recalls (Health Canada)", by: "terms", async read(w, f) {
    const url = "https://recalls-rappels.canada.ca/sites/default/files/opendata-donneesouvertes/HCRSAMOpenData.json", r = await get(url, f, 180000), d = json(r);
    if (!Array.isArray(d) || d.length < 1000) throw new Error("file incomplete");
    const device = d.filter(x => x.Organization === "Medical devices" || /device/i.test(x.Category || "")), inPeriod = device.filter(x => x["Last updated"] >= w.since && x["Last updated"] <= w.until);
    if (!inPeriod.length) throw new Error("source returned no device records at all for the period");
    const hit = x => { const t = [x.Title, x.Product, x.Issue].join(" ").toLowerCase(); return w.terms.some(k => t.includes(k.toLowerCase())); };
    const items = inPeriod.filter(hit).map(x => ({ id: String(x.NID), title: x.Title, date: x["Last updated"], link: x.URL }));
    return { url, body: r.body, examined: inPeriod.length, undated: device.filter(x => !x["Last updated"]).length, total: items.length, items }; } },
  pubmed: { name: "Medical literature (PubMed)", by: "terms", async read(w, f) {
    const q = `(${w.terms.map(t => `"${t}"[tiab]`).join(" OR ")}) AND (adverse OR complication* OR failure* OR malfunction*)`;
    const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&tool=proof-of-looking&term=${encodeURIComponent(q)}&datetype=edat&mindate=${w.since.replaceAll("-", "/")}&maxdate=${w.until.replaceAll("-", "/")}&retmode=json&retmax=500`;
    const r = await get(url, f), d = json(r).esearchresult; if (!d || d.ERROR || d.count === undefined) throw new Error(d?.ERROR || "no count in the answer");
    return { url, body: r.body, total: +d.count, items: d.idlist.map(id => ({ id, title: "PubMed article " + id })) }; } },
};

// ---------- the sealed log ----------
export const readLog = dir => existsSync(dir + "/log.jsonl") ? readFileSync(dir + "/log.jsonl", "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
export function verify(dir) {
  let prev = FIRST, last = "", n = 0;
  for (const { seal, ...entry } of readLog(dir)) {
    if (entry.seq !== n || entry.prev !== prev || sha(canon(entry)) !== seal || entry.data.at < last) return { ok: false, brokenAt: n };
    prev = seal; last = entry.data.at; n++;
  }
  return { ok: true, entries: n, head: prev };
}
function append(dir, rows, data) {
  const entry = { seq: rows.length, prev: rows.at(-1)?.seal || FIRST, data }, row = { ...entry, seal: sha(canon(entry)) };
  mkdirSync(dir, { recursive: true }); appendFileSync(dir + "/log.jsonl", JSON.stringify(row) + "\n"); rows.push(row);
}

export async function run(watches, dir, { f = fetch, now } = {}) {
  const rows = readLog(dir), out = []; cache = new Map();
  for (const w of watches) for (const s of w.sources || Object.keys(SOURCES)) {
    const t = now ?? Date.now(), asked = sha(canon(SOURCES[s].by === "code" ? { code: w.code } : { terms: w.terms })).slice(0, 12);
    const good = rows.filter(r => r.data.watch === w.id && r.data.source === s && r.data.asked === asked && r.data.result === "checked");   // new search words start again from the beginning
    const seen = new Set(good.flatMap(r => r.data.newItems.map(i => i.id)));
    const since = good.length ? iso(Math.max(Date.parse(good.at(-1).data.until) - OVERLAP_DAYS * DAY, Date.parse(w.from))) : w.from, until = iso(t);
    const base = { at: new Date(t).toISOString(), watch: w.id, source: s, asked, searchedFor: SOURCES[s].by === "code" ? [w.code] : w.terms, since, until };
    let d;
    try { const r = await SOURCES[s].read({ ...w, since, until }, f);
      d = { ...base, result: "checked", url: r.url, sourceAsOf: r.asOf, total: r.total, examined: r.examined, undated: r.undated, byType: r.byType, allListed: r.items.length >= r.total, newItems: r.items.filter(i => !seen.has(i.id)), answerHash: sha(r.body) }; }
    catch (e) { d = { ...base, result: "not checked", reason: e.message }; }
    append(dir, rows, d); out.push(d);
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const cmd = process.argv[2], dir = process.argv[3] || "log";
  if (cmd === "verify") { const v = verify(dir); console.log(v); process.exit(v.ok ? 0 : 1); }
  if (cmd === "run") {
    const r = await run(JSON.parse(readFileSync("watches.json", "utf8")), dir), bad = r.filter(x => x.result !== "checked");
    for (const x of r) console.log(x.watch.padEnd(24), x.source.padEnd(14), x.result.padEnd(12), x.reason ?? `${x.total} found, ${x.newItems.length} new`);
    console.log(`${r.length - bad.length} of ${r.length} checks completed`); process.exit(bad.length === r.length ? 1 : 0);
  }
}
