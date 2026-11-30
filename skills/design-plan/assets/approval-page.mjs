#!/usr/bin/env node
// Turn a decisions file into one self-contained approval page.
//   node approval-page.mjs decisions.json out.html
//
// decisions.json:
// { "title": "...", "subtitle": "...", "batch": "gaps-2026-11-30",
//   "cards": [ { "id": "T1", "title": "...", "tag": "shared fix|verify first|decide|look",
//               "body": "one paragraph", "meta": "gaps 1,24 · scope: all looks",
//               "images": [ { "src": "img/hud/dashboard.png", "caption": "..." } ] } ] }
//
// Image paths are relative to where out.html is written. Decisions persist in localStorage under the
// `batch` id, so regenerating a page for a new batch never inherits stale verdicts.
import { readFileSync, writeFileSync } from "node:fs";

const [, , inPath, outPath] = process.argv;
if (!inPath || !outPath) {
	console.error("usage: approval-page.mjs decisions.json out.html");
	process.exit(2);
}
const d = JSON.parse(readFileSync(inPath, "utf8"));
if (!d.batch || !Array.isArray(d.cards) || d.cards.length === 0) {
	console.error("decisions.json needs a `batch` id and a non-empty `cards` array");
	process.exit(2);
}
const ids = new Set();
for (const c of d.cards) {
	if (!c.id || !c.title) throw new Error(`card needs id and title: ${JSON.stringify(c)}`);
	if (ids.has(c.id)) throw new Error(`duplicate card id ${c.id}`);
	ids.add(c.id);
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const tagClass = (t) => esc(String(t ?? "").split(/\s+/)[0]);

const cards = d.cards
	.map(
		(c) => `<section class="card" data-id="${esc(c.id)}" data-title="${esc(c.title)}">
<header><span class="id">${esc(c.id)}</span><h2>${esc(c.title)}</h2>${c.tag ? `<span class="tag ${tagClass(c.tag)}">${esc(c.tag)}</span>` : ""}</header>
<p>${esc(c.body)}</p>${c.meta ? `<div class="meta">${esc(c.meta)}</div>` : ""}
<div class="imgs">${(c.images ?? [])
			.map(
				(i) =>
					`<figure><a href="${esc(i.src)}" target="_blank"><img loading="lazy" src="${esc(i.src)}"></a><figcaption>${esc(i.caption)}</figcaption></figure>`,
			)
			.join("")}</div>
<div class="ctl"><button data-v="approve">Approve</button><button data-v="change">Change</button><button data-v="skip">Skip</button>
<input placeholder="note (optional)"></div></section>`,
	)
	.join("\n");

const html = `<!doctype html><meta charset=utf-8><title>${esc(d.title)}</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;background:#111;color:#ddd;margin:0;padding:24px;max-width:1300px;margin:auto}
h1{margin:0 0 4px}.sub{color:#999;margin-bottom:20px}
.card{background:#1b1b1d;border:1px solid #333;border-radius:10px;padding:16px 18px;margin:16px 0}
.card header{display:flex;gap:12px;align-items:center}.card h2{font-size:18px;margin:0;flex:1}
.id{background:#333;border-radius:6px;padding:2px 8px;font-weight:700}
.tag{font-size:12px;padding:2px 8px;border-radius:99px;background:#2a3a55}.tag.verify{background:#6b4e12}.tag.decide{background:#5a2a55}.tag.look{background:#2b4a33}
.meta{color:#888;font-size:13px}
.imgs{display:flex;flex-wrap:wrap;gap:12px;margin:12px 0}figure{margin:0;flex:1 1 560px;max-width:100%}
img{max-width:100%;border:1px solid #333;border-radius:6px;background:#000}figcaption{font-size:12px;color:#999}
.ctl{display:flex;gap:8px}.ctl button{background:#2a2a2d;color:#ddd;border:1px solid #444;border-radius:6px;padding:6px 14px;cursor:pointer}
.ctl input{flex:1;background:#111;color:#ddd;border:1px solid #444;border-radius:6px;padding:6px}
.card[data-state=approve]{border-color:#2e8b57}.card[data-state=change]{border-color:#c9a227}.card[data-state=skip]{border-color:#a33;opacity:.6}
button.on{background:#444!important;font-weight:700}
#bar{position:sticky;bottom:0;background:#111e;padding:12px;border-top:1px solid #333;display:flex;gap:10px;align-items:center}
#bar button{padding:8px 16px;background:#2e8b57;color:#fff;border:0;border-radius:6px;cursor:pointer}
textarea{width:100%;height:120px;background:#111;color:#ddd;border:1px solid #444;display:none;margin-top:8px}
</style>
<h1>${esc(d.title)}</h1>
<div class=sub>${esc(d.subtitle)}</div>
${cards}
<div id=bar><button id=copy>Copy decisions</button><span id=cnt></span></div>
<textarea id=out readonly></textarea>
<script>
const KEY='approval:'+${JSON.stringify(d.batch)};
const cards=[...document.querySelectorAll('.card')];
const S=JSON.parse(localStorage[KEY]||'{}');
const persist=()=>{localStorage[KEY]=JSON.stringify(S)};
function save(){persist();let n=0;
 cards.forEach(c=>{const s=S[c.dataset.id]||{};c.dataset.state=s.v||'';c.querySelectorAll('button').forEach(b=>b.classList.toggle('on',b.dataset.v==s.v));c.querySelector('input').value=s.n||'';if(s.v)n++});
 cnt.textContent=n+' / '+cards.length+' decided'}
cards.forEach(c=>{c.querySelectorAll('button').forEach(b=>b.onclick=()=>{(S[c.dataset.id]??={}).v=b.dataset.v;save()});
 c.querySelector('input').oninput=e=>{(S[c.dataset.id]??={}).n=e.target.value;persist()}});
copy.onclick=()=>{const t=${JSON.stringify(d.batch)}+'\\n'+cards.map(c=>{const s=S[c.dataset.id]||{};return c.dataset.id+' '+c.dataset.title+': '+(s.v||'undecided')+(s.n?' - '+s.n:'')}).join('\\n');
 out.style.display='block';out.value=t;out.select();navigator.clipboard?.writeText(t)};
save();
</script>
`;
writeFileSync(outPath, html);
console.log(outPath);
