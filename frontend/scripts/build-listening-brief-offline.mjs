import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(scriptDir, '..');
const data = JSON.parse(readFileSync(path.join(frontendDir, 'src/data/listening-brief.json'), 'utf8'));
const embedded = JSON.stringify(data).replace(/</g, '\\u003c');

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hospital Listening Brief | CensusChat</title>
<style>
:root{color-scheme:light;--ink:#101827;--muted:#475569;--line:#cbd5e1;--warm:#fff5f1;--accent:#bd3b1f}*{box-sizing:border-box}body{margin:0;background:#f7f8f5;color:var(--ink);font:16px/1.5 Arial,Helvetica,sans-serif}main{max-width:980px;margin:0 auto;padding:32px 20px 56px}header{border-bottom:1px solid var(--line);padding-bottom:22px}.kicker{color:var(--accent);font-size:12px;font-weight:700;letter-spacing:.14em;text-transform:uppercase}h1{font-size:clamp(34px,6vw,58px);line-height:1.02;margin:10px 0}h2{font-size:24px;line-height:1.2;margin:0}h3{font-size:16px;margin:0 0 6px}p{margin:0 0 10px}.muted{color:var(--muted);font-size:14px}.chooser{display:flex;align-items:end;justify-content:space-between;gap:16px;background:#fff;border:1px solid var(--line);border-radius:14px;padding:16px;margin:24px 0}.chooser label{display:block;color:var(--muted);font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase}.chooser select{min-width:280px;padding:10px;border:1px solid #64748b;border-radius:8px;background:#fff;font-weight:700;font-size:15px}.lead{border:1px solid #e7b9aa;border-left:5px solid var(--accent);background:var(--warm);border-radius:12px;padding:18px;margin:24px 0}.lead h2{font-size:21px}.lead .ask{color:#7c2d12;margin-top:12px}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}.card{background:#fff;border:1px solid var(--line);border-radius:12px;padding:14px}.stat{border-top:1px solid #e5e7eb;padding:8px 0}.stat:first-child{border-top:0;padding-top:0}.stat b{display:block;font-size:19px}.stat small{color:var(--muted);display:block}.questions{background:#fff;border:1px solid var(--line);border-radius:12px;padding:18px;margin-top:14px}.questions li+li{margin-top:7px}.actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:18px}.actions button{border:1px solid #64748b;border-radius:8px;background:#101827;color:#fff;padding:10px 14px;font-weight:700;cursor:pointer}.actions button.secondary{background:#fff;color:#101827}.sources{border-top:1px solid var(--line);margin-top:24px;padding-top:14px;font-size:12px;color:var(--muted)}a{color:#1d4ed8}#status{min-height:1.5em;color:var(--muted);font-size:13px}@media(max-width:700px){main{padding:22px 14px 44px}.chooser{display:block}.chooser select{width:100%;margin-top:10px;min-width:0}.grid{grid-template-columns:1fr}.lead h2{font-size:19px}}@media print{body{background:#fff}main{padding:0}.chooser,.actions,#status{display:none}.grid{grid-template-columns:repeat(3,1fr)}.card,.lead,.questions{break-inside:avoid}.sources{font-size:9px}}
</style>
</head>
<body><main>
<header><p class="kicker">CensusChat · standalone offline demo</p><h1>Hospital Listening Brief</h1><p>Use public figures to choose one question for the room: <span id="question"></span></p><p class="muted">This file embeds the pinned public slice. It needs no signup, key, server, or network request to show the figures.</p></header>
<div class="chooser"><div><label for="county">Choose a real county</label><p class="muted">The selected FIPS is saved in the URL fragment.</p></div><select id="county"></select></div>
<section id="brief"></section>
<p id="status" role="status"></p>
<footer class="sources" id="sources"></footer>
</main>
<script>
const DATA=${embedded};
const countyByFips=new Map(DATA.counties.map(c=>[c.fips,c]));
const esc=(value)=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pct=(value)=>value===null?'Not published':value.toFixed(1)+'%';
const count=(value)=>value.toLocaleString('en-US');
const placeText=(m)=>m.status==='published'&&m.value!==null?esc(pct(m.value)+' ('+pct(m.low)+'–'+pct(m.high)+')'):'Not published';
const textBrief=(c)=>{const g=DATA.guidance[c.fips];const firstAction=g.firstAction.replace(/^Ask:\\s*/, '');return ['CensusChat — Hospital Listening Brief',c.name+', '+c.state+' · FIPS '+c.fips,'Question: '+DATA.question,'','Local lead',g.localLead,'','Ask this first',firstAction,'','ACS context (2020–2024 5-year estimates)','- Population: '+count(c.acs.population),'- Age 65+: '+pct(c.acs.age65PlusPct),'- Below poverty level: '+pct(c.acs.povertyPct),'- Occupied housing units with no vehicle: '+pct(c.acs.noVehiclePct),'- Uninsured ages 19–64: '+pct(c.acs.uninsured19to64Pct),'','CDC PLACES modeled county estimates (2025 release; 2023 data)',...c.places.map(m=>'- '+m.label+': '+(m.status==='published'&&m.value!==null?pct(m.value)+' (95% CI '+pct(m.low)+'–'+pct(m.high)+')':'Not published in pinned PLACES release (not zero; do not infer).')),'','HRSA listed active service-delivery site records: '+count(c.hrsa.activeSiteRecords),'This is a site-record count, not provider capacity, appointment availability, travel time, quality, or an access rate.','','Local questions',...g.localQuestions.map(q=>'- '+q),'','Sources (retrieved dates): ACS '+DATA.sources.acs.url+' ('+DATA.sources.acs.retrievedOn+'); CDC PLACES '+DATA.sources.places.landingUrl+' ('+DATA.sources.places.retrievedOn+'); HRSA '+DATA.sources.hrsa.url+' ('+DATA.sources.hrsa.retrievedOn+')','Built from the pinned '+DATA.schemaVersion+' data slice on '+DATA.generatedOn+'.'].join('\\n')};
const sourceLink=(url,label)=>'<a href="'+esc(url)+'" target="_blank" rel="noreferrer">'+esc(label)+'</a>';
const render=()=>{
  const requested=location.hash.slice(1);
  const hasRequested=requested !== '';
  const c=hasRequested ? countyByFips.get(requested) : countyByFips.get(DATA.defaultFips);
  const select=document.querySelector('#county');
  const brief=document.querySelector('#brief');
  const sources=document.querySelector('#sources');
  const status=document.querySelector('#status');
  document.querySelector('#question').textContent=DATA.question;
  status.textContent='';
  if (!c) {
    select.value='';
    brief.innerHTML='<section class="lead" role="alert"><p class="kicker">County not available</p><h2>Choose a county from this public example slice.</h2><p>The county code “'+esc(requested)+'” is not in the pinned counties. No figures, export, or print handout were generated for it.</p></section>';
    sources.innerHTML='';
    return;
  }
  select.value=c.fips;
  const g=DATA.guidance[c.fips];
  const firstAction=g.firstAction.replace(/^Ask:\\s*/, '');
  brief.innerHTML='<section class="lead"><p class="kicker">Local lead</p><h2>'+esc(g.localLead)+'</h2><p class="ask"><b>Ask this first:</b> '+esc(firstAction)+'</p></section><div class="grid"><section class="card"><h3>ACS context</h3><p class="muted">2020–2024 5-year survey estimates</p>'+[['Population',count(c.acs.population),'people'],['Age 65+',pct(c.acs.age65PlusPct),'population'],['Below poverty',pct(c.acs.povertyPct),'population'],['No vehicle',pct(c.acs.noVehiclePct),'occupied housing units'],['Uninsured, ages 19–64',pct(c.acs.uninsured19to64Pct),'civilian noninstitutionalized population ages 19–64']].map(([l,v,d])=>'<div class="stat"><span>'+l+'</span><b>'+v+'</b><small>'+d+'</small></div>').join('')+'<p class="muted">Survey estimates carry sampling error. Denominators vary by measure.</p></section><section class="card"><h3>CDC PLACES signals</h3><p class="muted">2023 modeled crude prevalence · 2025 release</p>'+c.places.map(m=>'<div class="stat"><span>'+esc(m.label)+'</span><b>'+placeText(m)+'</b><small>'+(m.status==='published'?'adults · 95% CI':'not zero; do not infer')+'</small></div>').join('')+'<p class="muted">Model estimates are not rankings, trends, counts of named people, or community input.</p></section><section class="card"><h3>HRSA listed sites</h3><div class="stat"><b>'+count(c.hrsa.activeSiteRecords)+'</b><small>active service-delivery site records</small></div><p class="muted">A record count is not capacity, appointment availability, travel time, quality, or an access rate.</p></section></div><section class="questions"><h3>Questions for the room</h3><ul>'+g.localQuestions.map(q=>'<li>'+esc(q)+'</li>').join('')+'</ul><div class="actions"><button id="copy">Copy text</button><button id="download" class="secondary">Export .txt</button><button id="print" class="secondary">Print</button></div></section>';
  sources.innerHTML='<b>Sources and limits.</b> ACS retrieved '+esc(DATA.sources.acs.retrievedOn)+' · CDC PLACES retrieved '+esc(DATA.sources.places.retrievedOn)+' · HRSA retrieved '+esc(DATA.sources.hrsa.retrievedOn)+' · '+sourceLink(DATA.sources.acs.url,'ACS endpoint')+' · '+sourceLink(DATA.sources.places.landingUrl,'CDC PLACES dataset')+' · '+sourceLink(DATA.sources.hrsa.url,'HRSA download')+'<br>Embedded '+esc(DATA.schemaVersion)+' · '+esc(DATA.canonicalSha256)+' · generated '+esc(DATA.generatedOn)+'.';
  document.querySelector('#copy').onclick=async()=>{await navigator.clipboard.writeText(textBrief(c));status.textContent='Copied a meeting-ready text brief.'};
  document.querySelector('#download').onclick=()=>{const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([textBrief(c)],{type:'text/plain'}));a.download='censuschat-'+c.fips+'-listening-brief.txt';a.click();status.textContent='Downloaded a copyable text brief.'};
  document.querySelector('#print').onclick=()=>window.print();
};
const select=document.querySelector('#county');
const placeholder=document.createElement('option');
placeholder.value='';
placeholder.disabled=true;
placeholder.textContent='Choose a county';
select.appendChild(placeholder);
DATA.counties.forEach(c=>{const o=document.createElement('option');o.value=c.fips;o.textContent=c.name+', '+c.state+' · '+c.fips;select.appendChild(o)});
select.onchange=()=>{location.hash=select.value;render()};
window.onhashchange=render;
render();
</script></body></html>`;

writeFileSync(path.join(frontendDir, 'public/listening-brief-offline.html'), html);
console.log(`Wrote ${path.join(frontendDir, 'public/listening-brief-offline.html')}`);
