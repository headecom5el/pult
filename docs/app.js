// Gives the page the same small database interface it had on claude.ai.
// Storage: one JSON file in a private GitHub repository; every save is a commit.
(() => {
  const REPO = 'headecom5el/pult-data', FILE = 'data.json', KEY = 'pult.token';
  const API = `https://api.github.com/repos/${REPO}/`, URL_ = API + 'contents/' + FILE;
  const POLL = 10000, GATHER = 500;
  let store = { topics: {}, people: {}, meta: {} };
  let sha = null, etag = null, loaded = false, timer = null, token = null, pulling = null, saving = false, saveTimer = null, savedAt = 0, changed = 0;
  const old = new Set(); // versions replaced by our own saves; GitHub may still serve them for a moment
  let pending = [];
  const watch = [];
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fault = (code) => Object.assign(new Error(code), { code });

  const decode = (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\s/g, '')), (c) => c.charCodeAt(0)));
  const encode = (s) => { let b = ''; for (const x of new TextEncoder().encode(s)) b += String.fromCharCode(x); return btoa(b); };
  // One document per line keeps the commit history readable.
  const dump = (s) => '{\n' + ['meta', 'people', 'topics'].map((c) => `"${c}": {\n` + Object.keys(s[c]).sort().map((i) => JSON.stringify(i) + ': ' + JSON.stringify(s[c][i])).join(',\n') + '\n}').join(',\n') + '\n}\n';
  const apply = (s, ops) => {
    const o = { topics: { ...s.topics }, people: { ...s.people }, meta: { ...s.meta } };
    for (const p of ops) o[p.col][p.id] = { ...o[p.col][p.id], ...p.patch };
    // Every task gets the next free number. It is counted on the newest version at each save, so numbers do not repeat.
    let top = Math.max(0, ...Object.values(o.topics).map((t) => t.num || 0));
    for (const i in o.topics) if (!o.topics[i].num) o.topics[i] = { ...o.topics[i], num: ++top };
    return o;
  };
  const snap = (col, id) => {
    const m = apply(store, pending)[col], wrap = (i, d) => ({ id: i, exists: !!d, data: () => structuredClone(d) });
    return id ? wrap(id, m[id]) : { metadata: { fromCache: !loaded }, docs: Object.entries(m).map(([i, d]) => wrap(i, d)) };
  };
  const fire = () => loaded && watch.forEach((w) => w.cb(snap(w.col, w.id)));

  async function call(method = 'GET', body, headers = {}, url = URL_) {
    const r = await fetch(url, { method, cache: 'no-store', referrerPolicy: 'no-referrer', body: body && JSON.stringify(body),
      headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + token, ...headers } });
    if (r.status === 401) throw fault('auth');
    if (r.status === 404) throw fault('missing');
    if (r.status === 409 || r.status === 422) throw fault('conflict');
    if (!r.ok && r.status !== 304) throw fault(r.status === 403 || r.status === 429 ? 'denied' : 'http');
    return r;
  }
  async function read(force) {
    const r = await call('GET', null, etag && !force ? { 'if-none-match': etag } : {});
    if (r.status === 304) return false;
    const j = await r.json();
    if (j.sha === sha) { etag = r.headers.get('etag'); return false; }
    if (old.has(j.sha) && Date.now() - savedAt < 30000) return false;
    store = { topics: {}, people: {}, meta: {}, ...JSON.parse(decode(j.content)) };
    sha = j.sha; etag = r.headers.get('etag'); changed++;
    return true;
  }
  function pull() {
    clearTimeout(timer);
    return pulling ??= (async () => {
      await null; // `pulling` must be assigned first: without it a refresh during a save finished at once and blocked all later ones
      try {
        if (!saving && (await read())) { loaded = true; fire(); }
        note('');
        await pullChat();
      } catch (e) {
        if (e.code === 'auth') login('Токен не подошёл или его срок истёк. Создай новый и вставь сюда.');
        else note(e.code === 'denied' ? 'GitHub временно не принимает запросы. Правки сейчас могут не сохраниться.' : 'Нет связи с базой. Правки сейчас не сохранятся.');
      }
      pulling = null;
      timer = setTimeout(pull, document.hidden ? POLL * 6 : POLL);
    })();
  }
  let mine = '';
  function note(text) {
    const el = $('warn');
    if (!el || (!text && (!mine || el.textContent !== mine))) return;
    mine = text; el.textContent = text; el.hidden = !text;
  }

  // One line of the commit message per edit; the event log shows these lines until log/ catches up.
  const STATE = { draft: 'черновик', queued: 'в очередь', done: 'отправлено', skip: 'не отправляем', fail: 'не вышло' };
  function told(p, next) {
    const d = next[p.col][p.id], fields = Object.keys(p.patch).filter((k) => k !== 'log').join(', ');
    if (p.id.startsWith('out-')) return `P-${next.topics[d.topic]?.num}: Исходящие, ${d.sys === 'tg' ? 'Telegram' : d.sys === 'mail' ? 'почта' : d.sys} ${d.key || ''}: ${p.patch.state ? STATE[d.state] : 'правка текста'}`;
    if (p.col !== 'topics') return `${p.id}: ${fields}`;
    const had = (store.topics[p.id]?.log || []).map((l) => l.at + l.text), l = p.patch.log?.at(-1);
    return `P-${d.num}: ${!l || had.includes(l.at + l.text) ? fields : l.say ? 'Комментарий в карточке' : l.text}`; // an undo brings no new entry
  }

  // The event log: log/YYYY-MM.json is written by tools/pult.py; edits made here after it are read from the commit list.
  const file = async (m) => { try { return await (await call('GET', null, { accept: 'application/vnd.github.raw+json' }, API + `contents/log/${m}.json`)).json(); } catch (e) { if (e.code === 'missing') return null; throw e; } };
  async function log(months) {
    const d = new Date(); d.setDate(1);
    const name = () => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    let events = [], upto = null, more = false, got = 0;
    for (let i = 0; i <= months + 1 && got <= months; i++, d.setMonth(d.getMonth() - 1)) {
      const f = await file(name());
      if (!f) { if (got) break; continue; } // a new month starts without a file
      if (got++ === months) { more = true; break; }
      upto ??= f.upto; events = f.events.concat(events);
    }
    const list = await (await call('GET', null, {}, API + `commits?path=${FILE}&per_page=100`)).json();
    const end = list.findIndex((c) => c.sha === upto);
    const tail = list.slice(0, end < 0 ? undefined : end).filter((c) => c.commit.author.name !== 'Claude').reverse().flatMap((c) =>
      c.commit.message.split(/\n|; (?=P-\d+: )/).map((x) => /^P-(\d+): (.+)/.exec(x)).filter(Boolean).map(([, n, x]) => ({ at: c.commit.author.date, n: +n, s: x.startsWith('Исходящие,') ? 'out' : 'pult', w: 'me', x })));
    return { events: events.concat(tail), more };
  }

  // Chat with Claude. The site writes only chat/in.json and Claude only chat/out.json, so their saves never collide.
  const chat = { in: { list: [], etag: null, sha: null }, out: { list: [], etag: null, sha: null } };
  let chatTold = () => {};
  const join = (a, b) => [...new Map([...a, ...b].map((m) => [m.id, m])).values()].sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
  async function readChat(k, force) {
    const c = chat[k];
    let r;
    try { r = await call('GET', null, c.etag && !force ? { 'if-none-match': c.etag } : {}, API + `contents/chat/${k}.json`); } catch (e) { if (e.code === 'missing') return false; throw e; }
    if (r.status === 304) return false;
    const j = await r.json(), list = JSON.parse(decode(j.content)).messages;
    if (!list) return false;
    const had = c.list.length;
    c.sha = j.sha; c.etag = r.headers.get('etag');
    c.list = join(c.list, list); // messages are only ever added, so a late answer from GitHub cannot lose one
    return c.list.length !== had;
  }
  async function pullChat() { // a fault here must not look like lost tasks
    try { if ((await Promise.all([readChat('out'), readChat('in')])).some(Boolean)) chatTold(); } catch {}
  }
  async function say(n, x) {
    const c = chat.in, m = { id: 'm-' + crypto.randomUUID().slice(0, 8), at: new Date().toISOString(), n, x };
    c.list.push({ ...m, wait: true });
    try {
      for (let i = 0; ; i++) {
        try {
          if (i || !c.sha) { await sleep(300 * i); await readChat('in', true); }
          const list = join(c.list.filter((y) => !y.wait), [m]);
          const j = await (await call('PUT', { message: 'chat', content: encode('{"messages":[\n' + list.map((y) => JSON.stringify(y)).join(',\n') + '\n]}\n'), ...(c.sha && { sha: c.sha }) }, {}, API + 'contents/chat/in.json')).json();
          c.sha = j.content.sha; c.etag = null; c.list = join(c.list, [m]);
          return;
        } catch (e) { if (e.code !== 'conflict' || i > 5) throw e; }
      }
    } catch (e) { c.list = c.list.filter((y) => y.id !== m.id); throw e; }
  }

  // Edits made close together go into one commit; one save runs at a time.
  async function flush() {
    if (saving || !pending.length) return;
    saving = true;
    if (pulling) await pulling;
    const ops = pending.slice();
    let error = null;
    for (let i = 0; ; i++) {
      try {
        if (i) { await sleep(300 * i); await read(true); }
        const next = apply(store, ops);
        const message = [...new Set(ops.map((p) => told(p, next)))].join('\n').slice(0, 1500);
        const j = await (await call('PUT', { message, content: encode(dump(next)), sha })).json();
        old.add(sha); store = next; sha = j.content.sha; old.delete(sha); etag = null; savedAt = Date.now();
        break;
      } catch (e) {
        if (e.code === 'conflict' && i < 6) continue; // somebody saved first: take their version and repeat
        error = e; break;
      }
    }
    pending = pending.filter((p) => !ops.includes(p));
    saving = false;
    ops.forEach((p) => (error ? p.no(error) : p.yes()));
    fire();
    if (error?.code === 'auth') login('Токен не подошёл или его срок истёк. Создай новый и вставь сюда.');
    if (pending.length) flush();
  }
  const send = (col, id, patch) => new Promise((yes, no) => {
    pending.push({ col, id, patch, yes, no });
    clearTimeout(saveTimer); saveTimer = setTimeout(flush, GATHER);
  });

  const doc = (col, id) => ({ id, update: (d) => send(col, id, d), set: (d) => send(col, id, d), onSnapshot: (cb) => { watch.push({ col, id, cb }); if (loaded) cb(snap(col, id)); } });
  const db = {
    log, version: () => sha,
    chat: { say, list: () => join(chat.in.list, chat.out.list.map((m) => ({ ...m, c: true }))), watch: (cb) => { chatTold = cb; cb(); } },
    doc: (path) => doc(...path.split('/')),
    collection: (col) => ({ doc: () => doc(col, crypto.randomUUID()), limit: () => ({ onSnapshot: (cb) => { watch.push({ col, cb }); if (loaded) cb(snap(col)); } }) }),
  };

  let enter = null;
  function login(message) {
    $('login').hidden = false; $('app').inert = true; $('lerr').textContent = message || ''; $('ltok').value = ''; $('ltok').focus();
    return new Promise((done) => { enter = done; });
  }
  $('lform').addEventListener('submit', async (e) => {
    e.preventDefault(); e.stopPropagation();
    const before = token; token = $('ltok').value.trim(); if (!token) return;
    $('lgo').disabled = true; $('lerr').textContent = '';
    try {
      await read(true); loaded = true; localStorage.setItem(KEY, token);
      $('login').hidden = true; $('app').inert = false; $('ltok').value = ''; note(''); fire(); enter?.();
      clearTimeout(timer); timer = setTimeout(pull, POLL);
    } catch (x) {
      token = before;
      $('lerr').textContent = { auth: 'GitHub не принял этот токен.', missing: `У токена нет доступа к репозиторию ${REPO}.`, denied: 'У токена не хватает прав или GitHub временно ограничил запросы.' }[x.code] || 'Не получилось связаться с GitHub. Попробуй ещё раз.';
    }
    $('lgo').disabled = false;
  });
  $('logout').addEventListener('click', () => { localStorage.removeItem(KEY); location.reload(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && loaded) pull(); });
  addEventListener('beforeunload', (e) => { if (pending.length) e.preventDefault(); });
  window.claude = { use: async (k) => {
    if (k !== 'db') return null;
    token = localStorage.getItem(KEY);
    if (token) pull(); else login();
    return db;
  } };
})();
{
const $=i=>document.getElementById(i);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ICON={home:'<path d="M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z"/>',tasks:'<path d="M4 6l1.5 1.5L8 5M4 13l1.5 1.5L8 12M4 20l1.5 1.5L8 19M12 6.5h8M12 13.5h8M12 20h8" transform="translate(0 -1)"/>',people:'<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.5-4 3-6 6.5-6s6 2 6.5 6M16 4.8a3.5 3.5 0 0 1 0 6.4M18 14.5c2 .8 3.2 2.700 3.500 5.500"/>',done:'<rect x="3" y="4" width="18" height="5" rx="1.500"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"/>',
jira:'<path d="M12 3l9 9-9 9-9-9z"/><path d="M12 9l3 3-3 3-3-3z"/>',
feat:'<rect x="4" y="4" width="16" height="16" rx="4.500"/><path d="M8.500 12.300l2.400 2.400 4.600-5"/>',
list:'<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',board:'<rect x="4" y="4" width="6" height="16" rx="1.500"/><rect x="14" y="4" width="6" height="10" rx="1.500"/>',cal:'<rect x="3.500" y="5" width="17" height="15" rx="2.500"/><path d="M3.500 10h17M8 3v4M16 3v4"/>',user:'<circle cx="12" cy="8" r="4"/><path d="M4.500 20.500c.8-4 3.500-6 7.500-6s6.700 2 7.500 6"/>',fire:'<path d="M12 3c1 4 5.500 5.500 5.500 11a5.500 5.500 0 0 1-11 0c0-2 1-3.500 2-4.500.500 1.500 1.500 2 2 2C10 8 11 5.500 12 3z"/>',clock:'<circle cx="12" cy="12" r="8.500"/><path d="M12 7v5l3.500 2"/>',bolt:'<path d="M13 3L5 13.500h6L10 21l8-10.500h-6z"/>',broom:'<path d="M4 6h16M7 12h10M10 18h4"/>',
send:'<path d="M20.500 3.500L3.500 10.500l6.500 3 3 6.500z"/><path d="M20.500 3.500L10 13.500"/>',
reply:'<path d="M20 12a8 8 0 0 1-11.500 7.200L4 20.500l1.300-4.300A8 8 0 1 1 20 12z"/>',decide:'<path d="M12 21v-8M12 13L5 6M12 13l7-7M5 11V6h5M14 6h5v5"/>',do:'<path d="M5 13l4 4L19 7"/>',eye:'<path d="M2.500 12S6 5.500 12 5.500 21.500 12 21.500 12 18 18.500 12 18.500 2.500 12 2.500 12z"/><circle cx="12" cy="12" r="3"/>',
plus:'<path d="M12 5v14M5 12h14"/>',x:'<path d="M6 6l12 12M18 6L6 18"/>',dots:'<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3"/>',car:'<path d="M7 10l5 5 5-5"/>',pen:'<path d="M4 20l1-4L16.500 4.500l3 3L8 19z"/>',next:'<path d="M5 12h13M13 7l5 5-5 5"/>',mail:'<rect x="3" y="5" width="18" height="14" rx="2.500"/><path d="M4 7.500l8 6 8-6"/>',link:'<path d="M10 14a4 4 0 0 0 6 .400l3-3a4 4 0 0 0-5.700-5.700L12 7M14 10a4 4 0 0 0-6-.400l-3 3a4 4 0 0 0 5.700 5.700L12 17"/>',note:'<path d="M5 4h14v11l-5 5H5zM14 20v-5h5M8.500 9h7M8.500 13h3"/>',flag:'<path d="M5 21V4M5 4.500h13l-3 4.500 3 4.500H5"/>',group:'<rect x="4" y="4" width="16" height="6" rx="1.500"/><rect x="4" y="14" width="16" height="6" rx="1.500"/>',sort:'<path d="M8 5v14M8 19l-3.500-3.500M8 19l3.500-3.500M16 19V5M16 5l-3.500 3.500M16 5l3.500 3.500"/>',filter:'<path d="M4 5h16l-6 7.500V19l-4-2v-4.500z"/>',text:'<path d="M5 6h14M5 11h14M5 16h8"/>',folder:'<path d="M3.500 7a2 2 0 0 1 2-2h4l2 2.500h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',up:'<path d="M7 14l5-5 5 5"/>',down:'<path d="M7 10l5 5 5-5"/>',left:'<path d="M14 7l-5 5 5 5"/>',right:'<path d="M10 7l5 5-5 5"/>',search:'<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>',back:'<path d="M9 7L4 12l5 5M4 12h11a5 5 0 0 1 0 10h-3" transform="translate(0 -2)"/>'};
const ic=n=>`<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICON[n]}</svg>`;
const WAIT='Ждём других';
const NEED={'Ответить':['#2563d9','reply'],'Решить':['#8438d1','decide'],'Сделать':['#bd520a','do'],'Проконтролировать':['#0d7670','eye'],[WAIT]:['#626075','clock']};
const nc=n=>NEED[n]?.[0]||'#626075';
const PR={'Срочный':'#d2263d','Высокий':'#e08a00','Обычный':'#2f74e8','Низкий':'#8b8999'};
const HUE=['#6340e8','#0b7a75','#bd520a','#1f6fd6','#b0327a','#3d7a2a','#8a5a00','#8438d1','#b3362b','#2b6777','#626075','#94406b'];
const MON=['янв','фев','мар','апр','мая','июн','июл','авг','сен','окт','ноя','дек'];
const MONF=['Январь','Февраль','Март','Апрель','Май','Июнь','Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь'];
const MONG=['января','февраля','марта','апреля','мая','июня','июля','августа','сентября','октября','ноября','декабря'];
const WD=['воскресенье','понедельник','вторник','среда','четверг','пятница','суббота'];
const WS=['пн','вт','ср','чт','пт','сб','вс'];
const LIMIT=7;let OWA=''; // mail search address, comes from the private data

/* local calendar dates as YYYY-MM-DD; never toISOString, which shifts to UTC */
const iso=d=>d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
const dt=s=>{const[y,m,d]=s.split('-').map(Number);return new Date(y,m-1,d)};
const today=()=>iso(new Date());
const shift=n=>{const d=new Date();d.setDate(d.getDate()+n);return iso(d)};
const nextWork=()=>{const d=new Date();do d.setDate(d.getDate()+1);while(d.getDay()%6===0);return iso(d)};
const monday=()=>{const d=new Date();do d.setDate(d.getDate()+1);while(d.getDay()!==1);return iso(d)};
const days=s=>Math.round((dt(s)-dt(today()))/864e5);
const okDate=s=>/^\d{4}-\d\d-\d\d$/.test(s||'');
const dm=s=>+s.slice(8)+' '+MON[s.slice(5,7)-1];
const fmt=s=>{if(!okDate(s))return'';const n=days(s);return n===0?'Сегодня':n===1?'Завтра':n===-1?'Вчера':dm(s)+(Math.abs(n)>300?' '+s.slice(0,4):'')};
const hash=s=>[...s].reduce((a,c)=>(a*31+c.charCodeAt(0))>>>0,7);
const plural=(n,a,b,c)=>n%10===1&&n%100!==11?a:n%10>1&&n%10<5&&(n%100<10||n%100>20)?b:c;
const get=k=>{try{return JSON.parse(localStorage.getItem(k))}catch{return null}};

let db=null,topics=new Map(),people=new Map(),out=new Map(),comTo=new Set(),meta={},loaded=false,openId=null,history=[],toastT,pick=null,draft=null,renameId=null;
let sel=new Set(),lastSel=null,order1=[],calM=new Date(),returnTo=null;
const old=get('svod2.ui')||{};
let ui=Object.assign({mode:old.mode==='board'?'board':'list',group:old.group||'need',sort:'smart',desc:true,slim:false,calF:'ctl',fWho:'',fPr:'',fNeed:'',fJira:'',fFeat:'',fCtl:'',fDue:'',groupJ:'jira',groupF:'feat',q:'',shut:{}},get('svod3.ui')||{});
const keep=()=>{try{localStorage.setItem('svod3.ui',JSON.stringify({...ui,q:''}))}catch{}};

/* reading */
const all=()=>[...topics.values()];
const live=()=>all().filter(t=>t.open!==false);
const T=id=>id==='new'?draft:topics.get(id);
const mine=t=>t.need!==WAIT;
const late=t=>okDate(t.due)&&t.due<today();
const who=t=>Array.isArray(t.who)?t.who:t.who?[t.who]:[];
const person=i=>people.get(i)||{name:String(i)};
const pname=i=>person(i).me?'Я':person(i).name;
const surname=i=>person(i).me?'Я':/^x-/.test(i)?person(i).name:person(i).name.split(' ')[0];
const myId=()=>[...people].find(([,p])=>p.me)?.[0]||'';
const projects=()=>[...new Set([...(Array.isArray(meta.projects)?meta.projects:[]),...all().map(t=>t.project).filter(Boolean)])];
const pcolor=p=>HUE[Math.max(0,projects().indexOf(p))%HUE.length];
const prRank=t=>({'Срочный':0,'Высокий':1,'Обычный':2,'Низкий':4})[t.pr]??3;
const smart=(a,b)=>prRank(a)-prRank(b)||(a.ctl||'9').localeCompare(b.ctl||'9')||(a.due||'9').localeCompare(b.due||'9')||String(a.title).localeCompare(String(b.title));
const SORT={smart:['Приоритет, затем контроль',smart],ctl:['По дате контроля',(a,b)=>(a.ctl||'9').localeCompare(b.ctl||'9')||smart(a,b)],due:['По крайнему сроку',(a,b)=>(a.due||'9').localeCompare(b.due||'9')||smart(a,b)],title:['Название',(a,b)=>String(a.title).localeCompare(String(b.title))],last:['Давно без движения',(a,b)=>(a.last||'0').localeCompare(b.last||'0')]};
const GROUP={need:'Действие',project:'Проект',pr:'Приоритет',who:'Человек',ctl:'Дата контроля',due:'Крайний срок',jira:'Jira',feat:'feat'};
/* trackers: a link to a Jira issue or a feat task marks the task; l.s is the status there, filled at sync */
const TR={jira:{n:'Jira',re:/^https:\/\/[^/]+\/browse\/([A-Z]\w*-\d+)/,no:'Нет в Jira',yes:'Есть в Jira',f:'fJira'},feat:{n:'feat',re:/^https:\/\/[^/]+\/app\/tasks\/(\d+)/,no:'Нет в feat',yes:'Есть в feat',f:'fFeat'}};
const tkey=(k,l)=>{const m=TR[k].re.exec(l?.u||'')?.[1];return m&&(k==='feat'?'#'+m:m)};
const tracker=l=>Object.keys(TR).find(k=>tkey(k,l));
const tlinks=(k,t)=>(Array.isArray(t.links)?t.links:[]).filter(l=>tkey(k,l));
const STAGE={'Не разобрана':['#8a5a00','note'],'В очереди':['#626075','clock'],'В работе':['#2563d9','bolt'],'Стоит':['#c02a3c','x'],'Готово':['#1c7a48','do'],'Не найдена':['#8a5a00','search'],'Статус появится после сверки':['#626075','eye']};
const stageOf=s=>!s?'Статус появится после сверки':/не найден/i.test(s)?'Не найдена':/hold|block|отлож/i.test(s)?'Стоит':/готов|done|cancel|closed|resolved|закры|отмен/i.test(s)?'Готово':/inbox|backlog/i.test(s)?'Не разобрана':/develop|review|test|verify|implement|in work|progress|в работе|проверк|актив/i.test(s)?'В работе':'В очереди';
// the first unfinished issue speaks for the task
const tmain=(k,t)=>{const l=tlinks(k,t);return l.find(x=>stageOf(x.s)!=='Готово')||l[0]};
const stage=(k,t)=>{const l=tmain(k,t);return l?stageOf(l.s):TR[k].no};
const tag=(k,t,small)=>{const l=tmain(k,t),a=tlinks(k,t),K=tkey(k,l);return l?`<a class="jk ${k}" href="${esc(l.u)}" target="_blank" rel="noopener" title="${esc(TR[k].n+': '+a.map(x=>tkey(k,x)+(x.s?', '+x.s:'')).join('; '))}" aria-label="Открыть в ${TR[k].n}: ${esc(K)}">${ic(k)}${small?'':`<span>${esc(K)}${a.length>1?' +'+(a.length-1):''}</span>`}</a>`:''};
// the key is spelled out where trackers are the point: in their own views and groupings; elsewhere the icon is enough
const tags=(t,v)=>{const f=v.k==='feat'||ui[gkey(v)]==='feat'?['feat','jira']:['jira','feat'],h=f.filter(k=>tlinks(k,t).length);return h.map((k,i)=>tag(k,t,i>0||v.k!==k&&ui[gkey(v)]!==k)).join('')};
// short number of our own; github-db.js gives it on the first save
const num=t=>t.num?'P-'+t.num:'';
const numTag=t=>t.num?`<span class="num">${num(t)}</span>`:'';
const pickToday=()=>live().filter(t=>t.ctl?t.ctl<=today():okDate(t.due)&&days(t.due)<=3).sort((a,b)=>prRank(a)-prRank(b)||mine(b)-mine(a)||!!a.tidy-!!b.tidy||(a.due||'9').localeCompare(b.due||'9')||smart(a,b));

/* saving: one write at a time per document */
const queue=new Map();
function save(id,patch){
  topics.set(id,{...topics.get(id),...patch});
  const job=(queue.get(id)||Promise.resolve()).then(()=>db.doc('topics/'+id).update(patch)).catch(e=>warn(e?.code==='quota_exceeded'?'Правка не сохранилась: в базе страницы закончилось место.':'Последняя правка не сохранилась. Проверь соединение и повтори её.'));
  queue.set(id,job);
}
const LABEL={next:'Шаг',ctl:'Контроль',due:'Крайний срок',need:'Действие',who:'Ответственный',project:'Проект',pr:'Приоритет',title:'Название',gist:'Суть'};
const shown=(k,v)=>k==='ctl'||k==='due'?(okDate(v)?dm(v):''):k==='who'?[].concat(v||[]).map(pname).join(', '):v;
/* outbox: replies to the sources of a task. The page only prepares them; Claude carries out what is queued.
   Telegram messages are never queued: the owner sends them. For a letter Claude only saves a draft reply.
   Stored next to meta/info as meta/out-*, so an older open tab does not drop them on save. */
const TG=/^https:\/\/web\.telegram\.org\/a\/#-?\d+$/;
const SYS={jira:['Jira','jira'],feat:['feat','feat'],tg:['Telegram','send'],mail:['Почта','mail']};
const DOES={comment:'Комментарий',due:'Сменить срок',close:'Закрыть задачу'};
const OST={draft:['Черновик','#6340e8','pen'],queued:['В очереди','#2563d9','clock'],fail:['Не вышло','#c02a3c','x'],done:['Сделано','#1c7a48','do']};
const outs=(st,id)=>[...out].filter(([,o])=>(!id||o.topic===id)&&st.includes(o.state)).map(([i,o])=>({...o,id:i})).sort((a,b)=>(b.at||'').localeCompare(a.at||'')||(b.n||0)-(a.n||0));
const outOpen=()=>outs(['draft','queued','fail']).length;
// where a reply can go: unfinished issues, linked chats, the latest letter
const active=t=>{const L=Array.isArray(t.links)?t.links:[],m=[...(t.mails||[])].sort((a,b)=>(b.d||'').localeCompare(a.d||''))[0];
  return[...L.filter(l=>tracker(l)&&!['Готово','Не найдена'].includes(stageOf(l.s))).map(l=>({sys:tracker(l),u:l.u,key:tkey(tracker(l),l)})),
    ...L.filter(l=>TG.test(l.u||'')).map(l=>({sys:'tg',u:l.u,key:l.t})),...(m?[{sys:'mail',u:'mail',key:m.w||'',sub:m.s||'',md:m.d||''}]:[])]};
const outName=o=>(o.sys==='feat'?'feat ':'')+o.key;
const does=o=>o.sys==='tg'?'Сообщение':o.sys==='mail'?'Ответ на письмо':DOES[o.act];
function putOut(id,p){
  out.set(id,{...out.get(id),...p});
  db.doc('meta/'+id).update(p).catch(()=>warn('Действие для источника не сохранилось. Проверь соединение и повтори.'));
}
// returns [id, patch that takes it back]
function propose(t,l,act,extra,state='draft'){
  const was=act!=='comment'||extra?.auto?outs(['draft','queued','fail'],t.id).find(o=>o.u===l.u&&o.act===act&&(act!=='comment'||o.auto)):null;
  const id=was?.id||'out-'+crypto.randomUUID().slice(0,8),back=was?{state:was.state,due:was.due||'',text:was.text||''}:{state:'skip'};
  putOut(id,{topic:t.id,...l,act,text:was?.text||'',state,at:today(),n:Date.now(),res:'',...extra});
  return[id,back];
}
// what an edit in the card means for the source; in Jira we may only comment, dates and statuses belong to the assignees
function reflect(id,patch){
  const t=topics.get(id),made=[],A=active(t),L=Object.keys(TR).map(k=>A.find(l=>l.sys===k)).filter(Boolean);
  const drop=f=>outs(['draft'],id).filter(f).forEach(o=>{made.push([o.id,{state:o.state}]);putOut(o.id,{state:'skip'})});
  if(patch.open===true)drop(o=>o.auto);
  else if(patch.open===false){drop(o=>o.act==='due');for(const l of L)made.push(l.sys==='feat'?propose(t,l,'close',{text:t.result||'',auto:true}):propose(t,l,'comment',{text:t.result||'Со стороны e-commerce вопрос закрыт.',auto:true}));
    // no issue to update: offer one message, to the chat or as a reply to the letter
    if(!L.length&&A[0])made.push(propose(t,A[0],'comment',{text:'По теме «'+t.title+'»: '+(t.result||'вопрос закрыт.'),auto:true}))}
  else if(okDate(patch.due))for(const l of L)made.push(l.sys==='feat'?propose(t,l,'due',{due:patch.due,auto:true}):propose(t,l,'comment',{text:'Предлагаем новый срок: '+(+patch.due.slice(8))+' '+MONG[patch.due.slice(5,7)-1]+'. Подтвердите, пожалуйста.',auto:true}));
  return made;
}
// list: [[id, patch], ...]; one undo step for all of them
function commit(list,msg){
  const step=[],made=[];
  for(const[id,p]of list){
    const patch={...p},t=T(id);if(!t)continue;
    if(id==='new'){Object.assign(draft,patch);continue}
    const back={},notes=[];
    for(const k of Object.keys(patch)){
      back[k]=t[k]??'';
      if(JSON.stringify(back[k])===JSON.stringify(patch[k])){delete patch[k];delete back[k];continue}
      if(LABEL[k])notes.push(LABEL[k]+': '+(shown(k,back[k])||'пусто')+' → '+(shown(k,patch[k])||'пусто'));
      if(k==='open')notes.push(patch.open?'Возвращена в работу':'Закрыта');
    }
    if(!Object.keys(patch).length)continue;
    if(notes.length){back.log=t.log||[];patch.log=[...back.log,{at:today(),text:notes.join('; ')}].slice(-40)}
    step.push([id,back]);save(id,patch);
    if('due'in patch||'open'in patch)made.push(...reflect(id,patch));
  }
  if(draft&&list.some(x=>x[0]==='new'))drawMake();
  if(!step.length)return;
  step.outs=made;history.push(step);if(history.length>50)history.shift();
  const to=[...new Set(made.filter(([i])=>out.get(i).state==='draft').map(([i])=>SYS[out.get(i).sys][0]))];
  if(msg&&to.length)msg+='. Ответ для источника ('+to.join(', ')+') ждёт в «Исходящих»';
  else if(msg&&list.every(([,p])=>p.open===false))msg+='. Отвечать некуда: активной связи с источником нет';
  if(msg)toast(step.length>1?msg+' ('+step.length+')':msg);
  render();if(openId)setTimeout(drawTask,0);
}
const change=(id,patch,msg)=>commit([[id,patch]],msg);
function undo(){const h=history.pop();$('toast').hidden=true;if(!h)return;h.forEach(([id,b])=>save(id,b));(h.outs||[]).forEach(([i,b])=>['draft','queued','skip'].includes(out.get(i)?.state)&&putOut(i,b));render();if(openId)drawTask()}
function toast(m,plain){$('undo').hidden=!!plain;$('tMsg').textContent=m;$('toast').hidden=false;clearTimeout(toastT);toastT=setTimeout(()=>$('toast').hidden=true,7000)}
function warn(m){$('warn').textContent=m||'';$('warn').hidden=!m}
const finish=ids=>{commit(ids.map(i=>[i,{open:false,closedAt:today()}]),ids.length>1?'Задачи закрыты':'Задача закрыта');ids.forEach(i=>sel.delete(i));if(ids.includes(openId))closeTask();else render()};
const preset=()=>{const v=view();return v.project?{project:v.project}:{}};
async function create(v){
  const ref=db.collection('topics').doc();
  const t={need:'Сделать',who:[myId()].filter(Boolean),project:'',ctl:nextWork(),...v,open:true,last:today(),log:[{at:today(),text:'Добавлена'}]};
  if(!t.project)t.project=projects().at(-1)||'Без проекта';
  topics.set(ref.id,{...t,id:ref.id});render();
  try{await ref.set(t);history.push([[ref.id,{open:false,closedAt:today(),result:'Добавлена по ошибке'}]]);toast('Задача добавлена'+(topics.get(ref.id)?.num?': '+num(topics.get(ref.id)):''))}
  catch{topics.delete(ref.id);render();warn('Задача не сохранилась: '+t.title);return null}
  return ref.id;
}

/* pieces */
const av=i=>{const p=person(i),n=p.name.split(' ');return`<span class="av ${/^x-/.test(i)?'x':''}" style="--c:${p.me?'#6340e8':HUE[hash(i)%HUE.length]}" title="${esc(p.name)}">${esc((n[0][0]||'')+(n[1]?.[0]||''))}</span>`};
const flag=c=>`<svg class="flag" viewBox="0 0 14 16" aria-hidden="true"><path d="M2 1v14" stroke="${c}" stroke-width="2" stroke-linecap="round"/><path d="M3 2h10l-2.600 3.500L13 9H3z" fill="${c}"/></svg>`;
const pill=n=>`<span class="pill" style="--c:${nc(n)}">${ic(NEED[n]?.[1]||'do')}${esc(n||'Без действия')}</span>`;
const pi=p=>`<span class="pi" style="--c:${pcolor(p)}">${esc(p[0]||'?')}</span>`;
const btn=(k,t,inner,label)=>`<button type="button" class="pick" data-pick="${k}" data-id="${esc(t.id)}" aria-label="${esc(label)}" title="${esc(label)}">${inner}</button>`;
const none=(i,s)=>`<span class="none">${ic(i)}<span>${s}</span></span>`;
const P={
 who:(t,full)=>{const w=who(t);return btn('who',t,w.length?`<span class="avs">${w.slice(0,3).map(av).join('')}</span>`+(full?`<span class="ell">${esc(w.map(surname).join(', '))}</span>`:w.length>3?'+'+(w.length-3):''):none('user','Назначить'),'Ответственный: '+(w.map(pname).join(', ')||'не назначен'))},
 need:t=>btn('need',t,pill(t.need),'Действие: '+t.need),
 // two dates, two shapes: control is a quiet eye and text, the deadline is a chip that turns amber, then red
 ctl:t=>btn('ctl',t,okDate(t.ctl)?`<span class="dc ${t.ctl<=today()?'on':''}">${ic('eye')}${fmt(t.ctl)}</span>`:none('eye','Дата контроля'),'Контроль, когда вернуться к задаче: '+(fmt(t.ctl).toLowerCase()||'нет')),
 due:t=>btn('due',t,okDate(t.due)?`<span class="dd ${late(t)?'late':days(t.due)<=3?'soon':''}">${ic('cal')}${!late(t)&&/^\d/.test(fmt(t.due))?'<i class="to">до</i>':''}${fmt(t.due)}</span>`:none('cal','Крайний срок'),(late(t)?'Крайний срок прошёл: ':'Крайний срок: ')+(fmt(t.due).toLowerCase()||'нет')),
 pr:t=>btn('pr',t,PR[t.pr]?flag(PR[t.pr])+`<span>${t.pr}</span>`:none('flag','Приоритет'),'Приоритет: '+(t.pr||'нет')),
 project:t=>btn('project',t,t.project?`<i class="sq" style="--c:${pcolor(t.project)}"></i>${esc(t.project)}`:none('folder','Проект'),'Проект: '+(t.project||'не выбран'))};
const says=t=>(t.log||[]).filter(l=>l.say).length;
const metaHtml=t=>{const m=(t.mails||[]).length,l=(t.links||[]).filter(x=>!tracker(x)&&!TG.test(x.u||'')).length,c=says(t);return m+l+c||t.note?`<span class="meta">${m?`<span title="Письма">${ic('mail')}${m}</span>`:''}${l?`<span title="Ссылки">${ic('link')}${l}</span>`:''}${t.note?`<span title="Есть заметка">${ic('note')}</span>`:''}${c?`<span title="Комментарии">${ic('reply')}${c}</span>`:''}</span>`:''};
const rowHtml=(t,v)=>{const g=v.k==='today'?t.next||t.gist:t.gist||t.next;return`<button class="chk" data-act="sel" role="checkbox" aria-checked="${sel.has(t.id)}" aria-label="Выбрать: ${esc(t.title)}"><i></i></button>
 <button class="st" data-act="done" title="Готово" aria-label="Закрыть: ${esc(t.title)}"><i style="--c:${nc(t.need)}"></i></button>
 <div class="nm">${renameId===t.id?`<input id="ren" data-f="title" value="${esc(t.title)}" aria-label="Название">`:`<button class="name" data-act="open"><span class="ell"><b>${esc(t.title)}</b>${ui.desc||v.k==='today'?'':numTag(t)}</span>${ui.desc||v.k==='today'?`<span class="l2">${numTag(t)}${v.project?'':`<span class="tag"><i class="sq" style="--c:${pcolor(t.project)}"></i>${esc(t.project)}</span>`}<span class="ell">${esc(g)}</span></span>`:''}</button>${tags(t,v)}${metaHtml(t)}
 <span class="acts"><button class="ib" data-act="rename" title="Переименовать" aria-label="Переименовать">${ic('pen')}</button><button class="ib" data-act="tomorrow" title="Контроль на следующий рабочий день" aria-label="Перенести контроль на следующий рабочий день">${ic('next')}</button><button class="ib" data-act="more" title="Ещё" aria-label="Ещё действия">${ic('dots')}</button></span>`}</div>
 ${v.showNeed?P.need(t):''}${P.who(t)}${P.ctl(t)}${P.due(t)}${P.pr(t)}
 ${v.tidy&&t.tidy?`<div class="why"><span class="soft">${esc(t.tidy)}</span><button class="btn" data-act="done">Закрыть</button><button class="btn" data-act="keep">Оставить</button></div>`:''}`};

/* views */
const V={list:['Все задачи','tasks',()=>true],mine:['За мной','user',mine],waiting:[WAIT,'clock',t=>!mine(t)],late:['Срок прошёл','fire',late],changed:['Изменилось при сверке','bolt',t=>t.chg&&t.chgAt===meta.syncedAt],tidy:['Разобрать','broom',t=>t.tidy],jira:['В Jira','jira',t=>tlinks('jira',t).length>0],feat:['В feat','feat',t=>tlinks('feat',t).length>0]};
// tracker views keep their own grouping
const gkey=v=>({jira:'groupJ',feat:'groupF'})[v.k]||'group';
function view(){
  const h=location.hash.slice(1);
  if(V[h])return{k:h,name:V[h][0],icon:V[h][1],f:V[h][2],task:true,tidy:h==='tidy'};
  if(h==='out')return{k:h,name:'Исходящие',icon:'send'};
  if(h==='log')return{k:h,name:'Лог событий',icon:'clock'};
  if(h==='chat')return{k:h,name:'Чат с Claude',icon:'reply'};
  if(h==='closed')return{k:h,name:'Закрыто',icon:'done'};
  if(h==='people')return{k:h,name:'Люди',icon:'people'};
  const m=/^p-(\d+)$/.exec(h),p=m&&projects()[m[1]-1];
  return p?{k:h,name:p,project:p,f:t=>t.project===p,task:true}:{k:'today',name:'Сегодня',icon:'home'};
}
function drawNav(v){
  const L=live(),cur=k=>v.k===k?' aria-current="page"':'';
  $('rail').innerHTML=[['today','Сегодня','home'],['list','Задачи','tasks',v.task],['chat','Чат','reply'],['out','Исходящие','send'],['log','Лог','clock'],['people','Люди','people'],['closed','Закрыто','done']].map(([k,n,i,on])=>`<a href="#${k}"${on||v.k===k?' aria-current="page"':''}>${ic(i)}${n}${(c=>c?`<b class="cnt">${c}</b>`:'')(k==='out'?outOpen():k==='chat'?fresh().length:0)}</a>`).join('');
  $('side').innerHTML='<h2>Задачи</h2>'+Object.entries(V).map(([k,[n,i,f]])=>`<a href="#${k}"${cur(k)}>${ic(i)}<b class="ell" style="font-weight:inherit">${n}</b><span>${L.filter(f).length}</span></a>`).join('')
    +'<h2>Проекты</h2>'+projects().map((p,i)=>`<a href="#p-${i+1}"${cur('p-'+(i+1))}>${pi(p)}<b class="ell" style="font-weight:inherit" title="${esc(p)}">${esc(p)}</b><span>${L.filter(t=>t.project===p).length}</span></a>`).join('');
  $('me').innerHTML=myId()?av(myId()):'';
}
let toolSrc='';
function drawTools(v){
  $('app').classList.toggle('slim',!!ui.slim);
  $('h').textContent=v.k==='today'?(s=>s[0].toUpperCase()+s.slice(1))(WD[new Date().getDay()])+', '+new Date().getDate()+' '+MONG[new Date().getMonth()]:v.name;
  $('ci').innerHTML=v.project?pi(v.project):`<span class="soft" style="display:grid">${ic(v.icon)}</span>`;
  $('sync').textContent=meta.syncedAt?'Сверка с источниками: '+fmt(meta.syncedAt).toLowerCase():'';
  $('tabs').hidden=!v.task;$('tools').hidden=!v.task&&v.k!=='log';
  if(v.k==='log')return putTools(logTools(),'Поиск в логе',LG.q);
  if(!v.task)return;
  $('tabs').innerHTML=[['list','Список','list'],['board','Доска','board'],['cal','Календарь','cal']].map(([k,n,i])=>`<button data-act="mode" data-v="${k}" aria-pressed="${ui.mode===k}">${ic(i)}${n}</button>`).join('');
  const nf=[ui.fNeed,ui.fWho,ui.fPr,ui.fJira,ui.fFeat].filter(Boolean).length,nd=ui.fCtl||ui.fDue;
  const df=(k,m,i,n)=>`<button class="btn ${k==='fDue'?'fd':'fc'} ${ui[k]?'on':''}" data-act="menu" data-v="${k}">${ic(i)}${n}${ui[k]?': '+esc(ui[k].toLowerCase()):''}</button>`;
  const h=(ui.mode==='cal'?'':`<button class="btn" data-act="menu" data-v="group">${ic('group')}Группа: ${GROUP[ui[gkey(v)]]}</button><button class="btn" data-act="menu" data-v="sort">${ic('sort')}${SORT[ui.sort][0]}</button>`)
   +`<button class="btn ${nf?'on':''}" data-act="menu" data-v="filter">${ic('filter')}Фильтр${nf?': '+[ui.fNeed,ui.fWho&&surname(ui.fWho),ui.fPr&&(ui.fPr==='-'?'Без приоритета':ui.fPr),ui.fJira,ui.fFeat].filter(Boolean).map(esc).join(', '):''}</button>${df('fCtl','ctl','eye','Контроль')}${df('fDue','due','cal','Крайний срок')}${nf||nd?`<button class="ib" data-act="nofilter" aria-label="Сбросить фильтр" title="Сбросить фильтр">${ic('x')}</button>`:''}`
   +(ui.mode==='list'?`<button class="btn ${ui.desc?'on':''}" data-act="desc" aria-pressed="${!!ui.desc}" aria-label="Показывать суть" title="Показывать суть">${ic('text')}</button>`:'');
  putTools(h,'Поиск в списке',ui.q);
}
function putTools(h,hint,val){
  if(h===toolSrc&&$('q'))return;
  toolSrc=h;const q=$('q'),f=q&&document.activeElement===q,p=f&&q.selectionStart;
  $('tools').innerHTML=h+`<label class="q">${ic('search')}<input id="q" type="search" placeholder="${hint}" aria-label="${hint}"></label>`;$('q').value=val;
  if(f){$('q').focus();$('q').setSelectionRange(p,p)}
}
const hay=t=>[num(t)+' ',t.title,t.gist,t.next,t.now,t.note,t.src,t.asg,t.project,t.need,...who(t).map(pname),...(t.links||[]).map(l=>l.t),...Object.keys(TR).map(k=>tlinks(k,t).length?k+' '+stage(k,t):''),...(t.mails||[]).map(m=>m.s+' '+m.w)].join(' ').toLowerCase();
// P-36 also typed with a Russian letter or in the wrong keyboard layout: п-36, р-36, з-36
const words=s=>s.trim().toLowerCase().split(/\s+/).filter(Boolean).map(w=>w.replace(/^[pпрзg]-?0*(\d+)$/,'p-$1 '));
const filtered=v=>{const q=words(ui.q);return live().filter(t=>v.f(t)&&(!ui.fNeed||t.need===ui.fNeed)&&(!ui.fWho||who(t).includes(ui.fWho))&&(!ui.fPr||(t.pr||'-')===ui.fPr)&&(!ui.fCtl||bucket(t)===ui.fCtl)&&(!ui.fDue||dueBucket(t)===ui.fDue)&&Object.entries(TR).every(([k,x])=>!ui[x.f]||(tlinks(k,t).length?x.yes:x.no)===ui[x.f])&&(!q.length||(h=>q.every(w=>h.includes(w)))(hay(t))))};
const BC=['Сегодня и раньше','Ближайшие 7 дней','Следующая неделя','Позже','Без даты'],BD=['Прошёл','Ближайшие 7 дней','Позже','Без срока'];
const dueBucket=t=>!okDate(t.due)?'Без срока':late(t)?'Прошёл':days(t.due)<=7?'Ближайшие 7 дней':'Позже';
const bucket=t=>!okDate(t.ctl)?'Без даты':t.ctl<=today()?'Сегодня и раньше':days(t.ctl)<=7?'Ближайшие 7 дней':days(t.ctl)<=14?'Следующая неделя':'Позже';
function groups(list,v){
  if(v.k==='today'){const l=pickToday(),s=live().filter(t=>!l.includes(t)&&okDate(t.ctl)&&days(t.ctl)<=7).sort(SORT.ctl[1]);
    return[['Главное на сегодня',l.slice(0,LIMIT),{c:'#6340e8',i:'fire'}],['Ещё на сегодня',l.slice(LIMIT),{c:'#2563d9',i:'clock'}],['Ближайшие 7 дней',s,{c:'#626075',i:'cal'}]].filter((g,i)=>!i||g[1].length)}
  const g=v.project&&ui.group==='project'?'need':ui[gkey(v)],by=f=>x=>list.filter(t=>f(t)===x).sort(SORT[ui.sort][1]);
  if(g==='project'){const b=by(t=>t.project);return projects().map(p=>[p,b(p),{c:pcolor(p),i:'folder',set:{project:p}}])}
  if(g==='pr'){const b=by(t=>PR[t.pr]?t.pr:'');return[...Object.keys(PR),''].map(p=>[p||'Без приоритета',b(p),{c:p==='Высокий'?'#a86400':PR[p]&&p!=='Низкий'?PR[p]:'#626075',i:'flag',set:{pr:p}}])}
  if(g==='who'){const b=by(t=>who(t)[0]||'');return[...new Set(list.map(t=>who(t)[0]||''))].sort((a,b)=>(person(b).me|0)-(person(a).me|0)||pname(a).localeCompare(pname(b))).map(i=>[i?pname(i):'Не назначен',b(i),{c:i?HUE[hash(i)%HUE.length]:'#626075',i:'user',set:{who:i?[i]:[]}}])}
  if(g==='ctl'){const b=by(bucket);return BC.map(p=>[p,b(p),{c:p===BC[0]?'#6340e8':'#626075',i:'eye'}])}
  if(g==='due'){const b=by(dueBucket);return BD.map(p=>[p,b(p),{c:p===BD[0]?'#cf2338':p===BD[1]?'#a86400':'#626075',i:'cal'}])}
  if(TR[g]){const b=by(t=>stage(g,t));return[...Object.keys(STAGE),TR[g].no].map(p=>[p,b(p),{c:STAGE[p]?.[0]||'#626075',i:STAGE[p]?.[1]||'folder'}]).filter(x=>x[1].length)}
  const b=by(t=>t.need);return Object.keys(NEED).map(n=>[n,b(n),{c:nc(n),i:NEED[n][1],set:{need:n}}]);
}
let last='';
function render(force){
  if(!loaded)return;
  if(down&&!force){held=true;return}
  held=false;
  const v=view(),B=$('body');
  drawNav(v);drawTools(v);
  for(const i of sel)if(topics.get(i)?.open===false||!topics.has(i))sel.delete(i);
  drawBulk();
  const kind=v.task?ui.mode:v.k;
  if(kind!==last){B.innerHTML=kind==='today'?'<div class="home"><div id="tiles"></div><div id="rows"></div><div id="aside"></div></div>':'';last=kind}
  if(v.k==='people')return drawPeople(B);
  if(v.k==='closed')return drawClosed(B);
  if(v.k==='log')return drawLog(B);
  if(v.k==='chat')return drawChat(B);
  if(v.k==='out')return drawOut(B);
  const l=v.task?filtered(v):live();
  if(v.task&&ui.mode==='cal'){order1=l.map(t=>t.id);return drawCal(B,l)}
  v.showNeed=v.k==='today'||ui[gkey(v)]!=='need'&&!(v.project&&ui.group==='project');
  B.classList.toggle('need',v.showNeed);B.classList.toggle('picking',sel.size>0);
  const G=groups(l,v);
  order1=G.flatMap(g=>g[1].map(t=>t.id));
  if(v.k==='today')drawHome();
  if(v.task&&ui.mode==='board')return drawBoard(B,G);
  drawList(v.k==='today'?$('rows'):B,G,v);
}
const colHead=v=>{const b=(k,n)=>`<button data-act="sort" data-v="${k}" class="${ui.sort===k&&k!=='smart'&&v.task?'up':''}">${n}</button>`;return`<span></span><span></span>${b('title','Название')}${v.showNeed?'<span>Действие</span>':''}<span>Кто</span>${b('ctl',ic('eye')+'Контроль')}${b('due',ic('cal')+'Крайний срок')}${b('smart','Приоритет')}`};
function drawList(B,G,v){
  const items=[],narrow=v.tidy||ui.q||ui.fWho||ui.fPr||ui.fNeed||ui.fJira||ui.fFeat||ui.fCtl||ui.fDue||!['list','today'].includes(v.k)&&!v.project;
  for(const[name,l,o]of G){
    if(!l.length&&v.k!=='today'&&(ui[gkey(v)]!=='need'||narrow))continue;
    const key=v.k+ui[gkey(v)]+name,shut=ui.shut[key]??(v.k==='today'&&name==='Ближайшие 7 дней'&&l.length>12);
    items.push(['g:'+name,`<button class="t" data-act="fold" data-key="${esc(key)}" aria-expanded="${!shut}"><span class="car" style="display:grid">${ic('car')}</span><span class="pill" style="--c:${o.c}">${ic(o.i)}${esc(name)}</span></button><span class="soft">${l.length}</span>${o.set?`<button class="ib" style="width:26px;height:26px" data-act="make" data-set="${esc(JSON.stringify(o.set))}" aria-label="Добавить: ${esc(name)}" title="Добавить задачу">${ic('plus')}</button>`:''}`,'gh'+(shut?' shut':'')]);
    if(shut)continue;
    if(l.length)items.push(['c:'+name,colHead(v),'cols']);
    else if(v.k==='today')items.push(['e:'+name,'<p class="soft" style="padding:10px 0">На сегодня всё разобрано. Задачи появятся здесь в день контроля.</p>','x']);
    for(const t of l)items.push([t.id,rowHtml(t,v),'row'+(ui.desc||v.k==='today'?' two':'')+(sel.has(t.id)?' sel':'')]);
    if(o.set&&!narrow)items.push(['a:'+name,`<input id="add-${hash(name)}" data-add="${esc(JSON.stringify({...o.set,...preset()}))}" placeholder="+ Добавить задачу" aria-label="Добавить задачу: ${esc(name)}">`,'addrow']);
  }
  if(!items.length)items.push(['none',`<h2>${all().length?'Здесь пусто':'Задач пока нет'}</h2><p>${ui.q||ui.fWho||ui.fPr||ui.fNeed||ui.fJira||ui.fFeat||ui.fCtl||ui.fDue?'Сними фильтр или измени поиск.':'Подходящих задач сейчас нет.'}</p>`,'state']);
  // keyed patching: untouched rows keep their DOM, so focus and scroll survive live updates
  const have=new Map([...B.children].map(e=>[e.dataset.k,e]));let at=B.firstElementChild;
  for(const[k,h,c]of items){
    let e=have.get(k);have.delete(k);
    if(!e){e=document.createElement('div');e.dataset.k=k;if(c.startsWith('row'))e.dataset.id=k}
    if(e.src!==h&&!e.querySelector('input:focus')){e.innerHTML=h;e.src=h}
    if(e.className!==c)e.className=c;
    if(e===at)at=at.nextElementSibling;else B.insertBefore(e,at);
  }
  have.forEach(e=>e.remove());
}
function drawHome(){
  const L=live(),n=pickToday().length;
  $('tiles').innerHTML=[['mine','user','#6340e8',L.filter(mine).length,'За мной'],['late','fire','#cf2338',L.filter(late).length,'Срок прошёл'],['waiting','clock','#626075',L.filter(t=>!mine(t)).length,WAIT],['tidy','broom','#0d7670',L.filter(t=>t.tidy).length,'Пора разобрать']].map(([k,i,c,x,s])=>`<a href="#${k}" style="--c:${c}"><i>${ic(i)}</i><b>${x}</b><span class="soft">${s}</span></a>`).join('');
  const W=projects().map((p,i)=>{const l=L.filter(t=>t.project===p);return[p,i,l.filter(mine).length,l.length]}).filter(x=>x[3]).sort((a,b)=>b[2]-a[2]||b[3]-a[3]),mx=Math.max(1,...W.map(x=>x[3]));
  const old=L.filter(t=>!mine(t)&&okDate(t.last)).sort((a,b)=>a.last.localeCompare(b.last)).slice(0,5);
  $('aside').innerHTML=`<section class="box"><h3>Нагрузка по проектам</h3>${W.map(([p,i,m,a])=>`<a href="#p-${i+1}"><span class="hd"><span class="ell">${esc(p)}</span><span class="soft">${m} из ${a}</span></span><span class="meter" style="width:${a/mx*100}%"><i style="width:${m/a*100}%"></i><i style="width:${100-m/a*100}%"></i></span></a>`).join('')}<p class="key"><span><i class="sq" style="--c:var(--acc)"></i>за мной</span><span><i class="sq" style="--c:light-dark(#b9b4cc,#5b5a6b)"></i>ждём других</span></p></section>
   ${old.length?`<section class="box"><h3>Дольше всего ждём</h3>${old.map(t=>{const d=-days(t.last);return`<button data-act="open" data-id="${esc(t.id)}"><span class="ell">${esc(t.title)}</span><span class="hd soft"><span class="ell">${esc(who(t).map(surname).join(', ')||'Не назначен')}</span><span>${d} ${plural(d,'день','дня','дней')}</span></span></button>`}).join('')}</section>`:''}`;
}
let boards=[];
function drawBoard(B,G){
  boards=G;const b=B.firstElementChild,x=B.scrollLeft,y=B.scrollTop,v=view();
  B.innerHTML=`<div class="board">${G.map(([n,l,o],i)=>`<section class="col" data-col="${i}" style="--c:${o.c}"><header><span class="pill">${ic(o.i)}${esc(n)}</span><span class="soft">${l.length}</span>${o.set?`<button class="ib" data-act="make" data-set="${esc(JSON.stringify(o.set))}" aria-label="Добавить: ${esc(n)}">${ic('plus')}</button>`:''}</header>${
    l.map(t=>`<article class="card" draggable="true" data-id="${esc(t.id)}"><b tabindex="0" role="button" data-act="open">${esc(t.title)}</b><p>${esc(t.gist||t.next)}</p>${v.showNeed?`<div class="f">${P.need(t)}</div>`:''}<div class="hd2">${numTag(t)}${v.project||ui[gkey(v)]==='project'?'':`<span class="tag soft"><i class="sq" style="--c:${pcolor(t.project)}"></i><span class="ell">${esc(t.project)}</span></span>`}<span class="meta">${tags(t,v)}${metaHtml(t)}</span></div><div class="f">${P.who(t)}${P.ctl(t)}${P.due(t)}${PR[t.pr]?btn('pr',t,flag(PR[t.pr]),'Приоритет: '+t.pr):btn('pr',t,none('flag',''),'Приоритет: нет')}</div></article>`).join('')}</section>`).join('')}</div>`;
  if(b)B.scrollTo(x,y);
}
function drawCal(B,l){
  // five weeks from the week of calM, so the days ahead are always in sight
  const s=new Date(calM.getFullYear(),calM.getMonth(),calM.getDate());s.setDate(s.getDate()-(s.getDay()+6)%7);const z=new Date(s);z.setDate(s.getDate()+34);
  const f=ui.calF,by={};l.forEach(t=>okDate(t[f])&&(by[t[f]]??=[]).push(t));
  const n=l.filter(t=>!okDate(t[f])).length,sx=B.scrollLeft,sy=B.scrollTop;let h='';
  for(let i=0;i<35;i++){const d=new Date(s);d.setDate(s.getDate()+i);const x=iso(d),e=(by[x]||[]).sort(smart);
    h+=`<div class="day ${i%7>4?'we':''} ${x===today()?'now':''}" data-day="${x}"><time datetime="${x}">${!i||d.getDate()===1?dm(x):d.getDate()}</time>${e.slice(0,4).map(t=>`<button class="ev ell" draggable="true" data-act="open" data-id="${esc(t.id)}" style="--c:${nc(t.need)}" title="${esc((num(t)+' '+t.title).trim())}">${esc(t.title)}</button>`).join('')}${e.length>4?`<button class="ev" style="--c:transparent" data-act="day" data-v="${x}">Ещё ${e.length-4}</button>`:''}</div>`}
  B.innerHTML=`<div class="cbar"><button class="ib" data-act="month" data-v="-1" aria-label="Раньше на 4 недели" title="Раньше">${ic('left')}</button><button class="ib" data-act="month" data-v="1" aria-label="Позже на 4 недели" title="Позже">${ic('right')}</button><h2>${dm(iso(s))} - ${dm(iso(z))} ${z.getFullYear()}</h2><button class="btn" data-act="month" data-v="0">Сегодня</button><span class="soft">${n?`Без даты: ${n}`:''}</span><div class="seg" role="group" aria-label="Какая дата"><button data-act="calf" data-v="ctl" aria-pressed="${f==='ctl'}">${ic('eye')}Контроль</button><button data-act="calf" data-v="due" aria-pressed="${f==='due'}">${ic('cal')}Крайний срок</button></div></div><div class="month">${WS.map(x=>`<span>${x}</span>`).join('')}${h}</div>`;
  B.scrollTo(sx,sy);
}
function drawClosed(B){
  if(B.querySelector('textarea:focus'))return;
  const l=all().filter(t=>t.open===false).sort((a,b)=>(b.closedAt||'').localeCompare(a.closedAt||''));order1=l.map(t=>t.id);
  B.innerHTML=l.map(t=>`<div class="per done" data-id="${esc(t.id)}"><span style="color:light-dark(#1c8a50,#5fd195);display:grid;place-items:center">${ic('do')}</span><button data-act="open">${numTag(t)}<b style="font-weight:500">${esc(t.title)}</b><br><span class="soft">Закрыта ${esc(fmt(t.closedAt).toLowerCase())}</span></button><textarea data-f="result" rows="1" placeholder="Чем закончилось" aria-label="Итог">${esc(t.result)}</textarea><span class="ln">${links(t)}</span><button class="btn" data-act="reopen">${ic('back')}Вернуть</button></div>`).join('')||'<div class="state"><h2>Пока пусто</h2><p>Сюда уходят закрытые задачи.</p></div>';
}
const outItem=(o,full)=>{
  const t=topics.get(o.topic),ed=o.state==='draft',S=OST[o.state],what=o.act==='due'&&!ed?'Сменить срок на '+(okDate(o.due)?dm(o.due):'?'):does(o);
  return`<div class="oi" data-out="${esc(o.id)}"><div class="oh">${/^https:/.test(o.u)?`<a class="lk" href="${esc(o.u)}" target="_blank" rel="noopener">`:'<span class="lk">'}${ic(SYS[o.sys][1])}${esc(outName(o))}${/^https:/.test(o.u)?'</a>':'</span>'}<b>${esc(what)}</b>${full?'':`<span class="pill" style="--c:${S[1]}">${ic(S[2])}${S[0]}</span>`}</div>
  ${full&&t?`<button class="ot" data-act="open" data-id="${esc(o.topic)}">${numTag(t)}${esc(t.title)}</button>`:''}
  ${o.sub?`<p class="soft">${esc(o.sub)}${o.md?', '+esc(fmt(o.md).toLowerCase()):''}</p>`:''}
  ${ed?`${o.act==='due'?`<div class="od"><label>Новый срок<input type="date" data-of="due" value="${esc(o.due)}"></label><label>Причина переноса<input data-of="text" value="${esc(o.text)}" placeholder="Её увидят в feat"></label></div>`:`<textarea data-of="text" rows="2" aria-label="Текст" placeholder="${o.act==='close'?'Комментарий к закрытию, можно оставить пустым':'Что написать. Это увидят коллеги'}">${esc(o.text)}</textarea>`}`:o.text?`<p>${esc(o.text)}</p>`:''}
  ${o.res?`<p class="soft">${esc(o.res)}</p>`:''}
  ${o.state==='done'?'':`<div class="ob">${ed?`${o.sys==='tg'?`<a class="btn on" data-act="outtg" href="${esc(TG.test(o.u)?o.u:'')}" target="_blank" rel="noopener">${ic('send')}Скопировать и открыть чат</a><button class="btn" data-act="outsent">${ic('do')}Отправил</button>`:`<button class="btn on" data-act="outgo">${ic('send')}${o.sys==='mail'?'В очередь на черновик':'В очередь'}</button>`}<button class="btn" data-act="outskip">Не нужно</button>`:`<button class="btn" data-act="outedit">${ic('pen')}Исправить</button><button class="btn" data-act="outskip">Убрать</button>`}</div>`}</div>`};
// the block inside the card
const outCard=t=>{const L=active(t),I=[...outs(['draft','fail','queued'],t.id),...outs(['done'],t.id).slice(0,3)];
  return L.length||I.length?`<h2>Отразить в источниках</h2>${I.map(o=>outItem(o)).join('')}${L.map(l=>`<div class="oa"><span>${ic(SYS[l.sys][1])}<span class="ell">${esc(outName(l))}</span></span>${Object.entries(l.sys==='feat'?{comment:'Комментарий',due:'Срок',close:'Закрыть'}:{comment:{jira:'Комментарий',tg:'Сообщение',mail:'Ответ на письмо'}[l.sys]}).map(([a,n])=>`<button class="btn" data-act="outnew" data-u="${esc(l.u)}" data-v="${a}">${n}</button>`).join('')}</div>`).join('')}`:''};
function drawOut(B){
  if(B.querySelector('textarea:focus,input:focus'))return;
  const q=outs(['queued']).length;
  B.innerHTML=`<div class="outs">${q?`<p class="say2">${ic('send')}<span>В очереди: ${q}. Напиши Claude «разнеси»: он проверит источники и выполнит всё, что в очереди.</span></p>`:''}${Object.entries(OST).map(([k,[n]])=>{const l=outs([k]).slice(0,k==='done'?30:999);return l.length?`<h2>${k==='draft'?'Черновики':n} <span class="soft">${l.length}</span></h2>${l.map(o=>outItem(o,1)).join('')}`:''}).join('')||'<div class="state"><h2>Отправлять нечего</h2><p>Закрой задачу, которая связана с feat, Jira, чатом или письмом. Здесь появится ответ для источника.</p></div>'}</div>`;
}
/* event log: who did what and where, newest first */
const LG={ev:null,more:false,months:1,max:300,q:'',src:'',ver:null,busy:false,err:false};
const LS={mail:['Почта','mail','#2563d9'],tg:['Telegram','send','#0d7670'],jira:['Jira','jira','#2563d9'],feat:['feat','feat','#6340e8'],sync:['Сверка','bolt','#a86400'],pult:['Pult','pen','#626075'],out:['Исходящие','send','#1c7a48']};
const logTools=()=>`<div class="seg" role="group" aria-label="Источник">${[['','Все'],...Object.entries(LS).map(([k,x])=>[k,x[0]])].map(([k,n])=>`<button data-act="logsrc" data-v="${k}" aria-pressed="${LG.src===k}">${n}</button>`).join('')}</div>`;
async function loadLog(){
  const v=db.version()+'/'+LG.months;if(LG.busy||LG.ver===v)return;
  LG.busy=true;
  try{const r=await db.log(LG.months);LG.ev=r.events.sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));LG.more=r.more;LG.ver=v;LG.err=false}catch{LG.err=true;LG.ver=v}
  LG.busy=false;if(view().k==='log')render();
}
// edits not yet described in log/ may come as bare field names
const FN={...LABEL,note:'Заметка',result:'Итог',open:'Открыта или закрыта',tidy:'Разбор'};
const logText=x=>/^[a-z]+(, [a-z]+)*$/i.test(x)?'Правка: '+([...new Set(x.split(', ').map(k=>FN[k]).filter(Boolean))].join(', ').toLowerCase()||'другое'):x;
function drawLog(B){
  loadLog();
  if(!LG.ev){B.innerHTML=`<div class="state"><h2>${LG.err?'Лог не загрузился':'Загружаю лог'}</h2>${LG.err?'<p>Проверь связь и открой раздел ещё раз.</p>':''}</div>`;return}
  const by=new Map(all().map(t=>[t.num,t])),meName=(person(myId()).name||'').split(' ')[1],q=words(LG.q);
  const wh=e=>e.w==='me'||e.w===meName?'Я':e.w==='feat'||e.w==='Jira'?'':e.w;
  const L=LG.ev.filter(e=>(!LG.src||e.s===LG.src)&&(!q.length||(h=>q.every(w=>h.includes(w)))([(e.n?'P-'+e.n:'')+' ',by.get(e.n)?.title,LS[e.s]?.[0],wh(e),logText(e.x)].join(' ').toLowerCase())));
  let day='',h='';
  for(const e of L.slice(0,LG.max)){
    const d=new Date(e.at),x=iso(d),t=by.get(e.n),S=LS[e.s]||LS.pult;
    if(x!==day){day=x;h+=`<h2>${fmt(x)}${/^\d/.test(fmt(x))?'':', '+dm(x)} <span class="soft">${L.filter(y=>iso(new Date(y.at))===x).length}</span></h2>`}
    h+=`<div class="ev1"><time class="soft">${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}</time><span class="src" style="--c:${S[2]}" title="${S[0]}">${ic(S[1])}</span><div>${t?`<button data-act="open" data-id="${esc(t.id)}"><b>${esc(t.title)}</b> <span class="soft">P-${e.n}</span></button>`:''}<p>${wh(e)?`<span class="soft">${esc(wh(e))}:</span> `:''}${esc(logText(e.x))}</p></div></div>`}
  B.innerHTML=`<div class="log">${h||'<div class="state"><h2>Ничего не нашлось</h2><p>Измени поиск или источник.</p></div>'}${L.length>LG.max||LG.more?`<button class="btn" data-act="logmore">Показать раньше</button>`:''}</div>`;
}
/* chat with Claude: messages about a task (n is its number) and general ones */
let CH=[],aiTab=false;const seen=new Set(get('pult.seen')||[]);
const chOf=n=>CH.filter(m=>m.n===n),fresh=()=>CH.filter(m=>m.c&&!seen.has(m.id));
const rich=x=>esc(x).replace(/\*\*(.+?)\*\*/g,'<b>$1</b>').replace(/https:\/\/[^\s<]*[^\s<.,;:!?)»]/g,u=>`<a href="${u}" target="_blank" rel="noopener">${u.length>60?u.slice(0,57)+'...':u}</a>`).replace(/(^|[\s(«>])P-(\d+)/g,'$1<a href="#$2">P-$2</a>');
const talk=(L,full)=>{
  const done=new Set(CH.flatMap(m=>m.re||[])),by=new Map(all().map(t=>[t.num,t]));let day='',h='';
  for(const m of L){const d=new Date(m.at),x=iso(d),t=full&&by.get(m.n);
    if(x!==day){day=x;h+=`<p class="dayl">${fmt(x)}</p>`}
    h+=`<div class="msg ${m.c?'':'me'}">${t?`<button class="ot" data-act="ask" data-id="${esc(t.id)}">${numTag(t)}${esc(t.title)}</button>`:''}<div class="x">${rich(m.x)}</div><time>${m.c?'Claude, ':''}${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}${m.c||done.has(m.id)?'':m.wait?', сохраняю':', ждёт ответа'}</time></div>`}
  return h;
};
function putTalk(E,h){if(E.src===h)return;const end=E.scrollHeight-E.scrollTop-E.clientHeight<60||E.src===undefined;E.src=h;E.innerHTML=h;if(end)E.scrollTop=1e6}
function drawChat(B){
  if(!$('c-in'))B.innerHTML=`<div class="chat"><div id="c-list" role="log" aria-label="Переписка"></div><div class="ask"><textarea id="c-in" rows="1" placeholder="Написать Claude" aria-label="Сообщение для Claude"></textarea><button class="btn main" data-act="aisend" data-v="c-in">${ic('send')}Отправить</button></div><p class="soft">«Разнеси» и отправку коллегам подтверждай в проекте Claude, не здесь.</p></div>`;
  putTalk($('c-list'),talk(CH,1)||'<div class="state"><h2>Сообщений пока нет</h2><p>Спроси о любой задаче. Чтобы было понятно, о какой речь, пиши из её карточки.</p></div>');look();
}
// the same chat inside the card, only this task
function drawAi(){const t=topics.get(openId);if(!t||!aiTab||!$('ai'))return;putTalk($('ai'),talk(chOf(t.num))||'<p class="soft">Спроси или поручи что-нибудь по этой задаче. Claude видит карточку и ответит здесь.</p>');look()}
function look(){ // replies on the screen count as read
  if(document.hidden)return;const any=OV.some(o=>!$(o).hidden),n=topics.get(openId)?.num;
  const L=fresh().filter(m=>openId?aiTab&&m.n===n:!any&&view().k==='chat');if(!L.length)return title();
  L.forEach(m=>seen.add(m.id));try{localStorage.setItem('pult.seen',JSON.stringify([...seen].slice(-1000)))}catch{}
  drawNav(view());title();
}
const title=()=>{const n=fresh().length;document.title=(n?`(${n}) `:'')+'Pult eCom'};
let known=null;
function chatNews(){
  CH=db.chat.list();if(!loaded)return;
  const L=fresh(),news=known&&L.filter(m=>!known.has(m.id));known=new Set(CH.map(m=>m.id));
  if(view().k==='chat')drawChat($('body'));drawAi();drawNav(view());aiMark();title();
  if(news?.some(m=>!seen.has(m.id)))toast('Claude ответил'+(news.at(-1).n?' по P-'+news.at(-1).n:'')+'. Смотри «Чат»',1);
}
function aiMark(){const b=$('ai-n'),t=topics.get(openId);if(b&&t){const n=fresh().filter(m=>m.n===t.num).length;b.hidden=!n;b.textContent=n}}
async function askClaude(x){
  const v=x.value.trim();if(!v)return x.focus();if(v.length>4000)return toast('Слишком длинно, оставь до 4000 знаков',1);
  const n=x.id==='d-ai'?topics.get(openId)?.num||0:0,p=db.chat.say(n,v);x.value='';chatNews();
  const E=$(x.id==='d-ai'?'ai':'c-list');if(E)E.scrollTop=1e6;
  try{await p}catch{if(!x.value)x.value=v;toast('Сообщение не сохранилось, попробуй ещё раз',1)}
  chatNews();
}
function drawPeople(B){
  if(B.querySelector('input:focus'))return;
  const n={};live().forEach(t=>who(t).forEach(i=>n[i]=(n[i]||0)+1));
  const l=[...people].sort((a,b)=>(b[1].me|0)-(a[1].me|0)||(n[b[0]]||0)-(n[a[0]]||0)||a[1].name.localeCompare(b[1].name));
  B.innerHTML=`<form id="pform" style="display:flex;flex-wrap:wrap;gap:8px;padding:14px 0"><input id="pn" placeholder="Фамилия Имя" aria-label="Фамилия и имя" style="flex:1 1 170px;width:auto"><input id="pj" placeholder="Должность" aria-label="Должность" style="flex:1 1 170px;width:auto"><input id="pe" placeholder="Почта" aria-label="Почта" style="flex:1 1 170px;width:auto"><button class="btn">${ic('plus')}Добавить человека</button></form>`
   +l.map(([i,p])=>`<div class="per">${av(i)}<b style="font-weight:600">${esc(p.name)}</b><span>${esc([p.job,p.dept].filter(Boolean).join(', '))||'<span class="soft">Должность не указана</span>'}</span><span class="soft ell">${esc(p.email)}</span>${n[i]?`<button class="btn" data-act="person" data-v="${esc(i)}" aria-label="Задачи: ${esc(p.name)}">${n[i]} ${plural(n[i],'задача','задачи','задач')}</button>`:'<span></span>'}</div>`).join('');
}
function drawBulk(){
  $('bulk').hidden=!sel.size;if(!sel.size)return;
  $('bulk').innerHTML=`<b>Выбрано: ${sel.size}</b>`+[['need','do','Действие'],['who','user','Кто'],['ctl','eye','Контроль'],['due','cal','Крайний срок'],['pr','flag','Приоритет'],['project','folder','Проект']].map(([k,i,n])=>`<button data-bulk="${k}">${ic(i)}${n}</button>`).join('')+`<button data-act="bulkdone">${ic('done')}Закрыть</button><button data-act="unsel" aria-label="Снять выбор">${ic('x')}</button>`;
}

/* overlays: the page behind is inert while one is open */
const OV=['task','make','pal'];
function cover(id,on){
  if(on&&!OV.some(o=>!$(o).hidden))returnTo=document.activeElement;
  $(id).hidden=!on;const any=OV.some(o=>!$(o).hidden);
  $('app').inert=any;if(any)$('bulk').hidden=true;else drawBulk();
  if(!any&&returnTo?.isConnected)returnTo.focus({preventScroll:true});
}
const links=t=>(Array.isArray(t.links)?t.links:[]).filter(l=>/^https:\/\//.test(l.u||'')).map(l=>`<a class="lk" href="${esc(l.u)}" target="_blank" rel="noopener">${ic(tracker(l)||(TG.test(l.u)?'send':'link'))}${esc(l.t)}${tracker(l)&&l.s?`<span class="soft">${esc(l.s)}</span>`:''}</a>`).join('');
const area=(k,l,t,ph,c='')=>`<label class="ed ${c}" for="d-${k}">${l}<textarea id="d-${k}" data-f="${k}" rows="1" placeholder="${ph||''}">${esc(t[k])}</textarea></label>`;
function drawTask(force){
  const t=topics.get(openId),E=$('tbox');
  if(!t){if(openId){openId=null;cover('task',false)}return}
  if(!$('task').hidden&&!force&&(down||E.contains(document.activeElement)&&/TEXTAREA|INPUT/.test(document.activeElement.tagName))){E.stale=true;return}
  E.stale=false;const same=E.dataset.id===openId,com=same&&$('d-com')?.value,ask=same&&$('d-ai')?.value,y=same?$('tmain')?.scrollTop||0:0,fid=same&&E.contains(document.activeElement)?document.activeElement.dataset.pick:null;E.dataset.id=openId;
  const i=order1.indexOf(openId),off=t.open===false;
  const facts=[['Что сейчас',t.now],['Изменилось',t.chg],['Статус в источнике',t.status],['Исполнитель',t.asg],['Последнее движение',fmt(t.last)],['Источник',t.src]].filter(x=>x[1]);
  const F=(i,n,k)=>`<div><span>${ic(i)}${n}</span>${k}</div>`;
  E.innerHTML=`<header>${t.num?`<button class="btn num" data-act="copynum" title="Скопировать номер" aria-label="Скопировать номер ${num(t)}">${num(t)}</button>`:''}<span class="tag">${t.project?pi(t.project):''}${esc(t.project)}</span><button class="ib" data-act="go" data-v="${i>0?esc(order1[i-1]):''}" ${i>0?'':'disabled style="opacity:.35"'} aria-label="Предыдущая задача" title="Предыдущая">${ic('up')}</button><button class="ib" data-act="go" data-v="${i>-1&&order1[i+1]?esc(order1[i+1]):''}" ${i>-1&&order1[i+1]?'':'disabled style="opacity:.35"'} aria-label="Следующая задача" title="Следующая">${ic('down')}</button>${off?`<button class="btn main" data-act="reopen">${ic('back')}Вернуть в работу</button>`:`<button class="btn main" data-act="done">${ic('do')}Готово</button>`}<button class="ib" data-act="hide" aria-label="Закрыть карточку" title="Закрыть (Esc)">${ic('x')}</button></header>
  <div id="tmain"><textarea class="ttl" id="d-title" data-f="title" rows="1" aria-label="Название">${esc(t.title)}</textarea>
  <div class="fld">${F('do','Действие',P.need(t))}${F('user','Кто',P.who(t,1))}${F('eye','Контроль',P.ctl(t))}${F('cal','Крайний срок',P.due(t))}${F('flag','Приоритет',P.pr(t))}${F('folder','Проект',P.project(t))}</div>
  ${area('next','Следующий шаг',t,'Что сделать дальше','next')}${area('gist','Суть',t,'О чём задача, одной строкой')}${area('note','Заметка',t,'Для себя')}${off?area('result','Итог',t,'Чем закончилось'):''}
  ${outCard(t)}
  ${facts.length?`<h2>Что известно</h2><dl class="facts">${facts.map(([k,x])=>`<dt>${k}</dt><dd>${esc(x)}</dd>`).join('')}</dl>`:''}
  <h2>Письма и ссылки</h2>${(t.mails||[]).map((m,i)=>`<div class="mail"><i>${ic('mail')}</i><span>${esc(m.s)}<br><span class="soft">${esc(m.w)}, ${esc(fmt(m.d).toLowerCase())}</span></span><button class="btn" data-act="mail" data-v="${i}">Найти в Outlook</button></div>`).join('')}
  <div class="ln" style="margin:10px 0">${links(t)}</div><input id="d-link" placeholder="Вставь ссылку на письмо, задачу или файл и нажми Enter" aria-label="Добавить ссылку"></div>
  <aside id="act"><div class="seg" role="group" aria-label="История или чат"><button data-act="aside" data-v="" aria-pressed="${!aiTab}">История</button><button data-act="aside" data-v="1" aria-pressed="${aiTab}">Claude<b class="cnt" id="ai-n" hidden></b></button></div>${aiTab?`<div id="ai" role="log" aria-label="Чат по задаче"></div><footer class="ask"><textarea id="d-ai" rows="1" placeholder="Написать Claude" aria-label="Сообщение для Claude"></textarea><button class="btn main" data-act="aisend" data-v="d-ai" aria-label="Отправить" title="Отправить (Enter)">${ic('send')}</button></footer>`:`<div id="log">${(t.log||[]).map(l=>l.say?`<div class="lg say"><time>${esc(fmt(l.at))}</time>${esc(l.text)}</div>`:`<div class="lg"><span>${esc(l.text)}</span><time>${esc(fmt(l.at).toLowerCase())}</time></div>`).join('')||'<p class="soft">Правок пока нет.</p>'}</div><footer>${active(t).length?`<div class="to"><span class="soft">Отправить и в:</span>${active(t).map(l=>`<button class="btn" data-act="comto" data-v="${esc(l.u)}" aria-pressed="${comTo.has(l.u)}">${ic(SYS[l.sys][1])}${esc(l.key)}</button>`).join('')}</div>`:''}<input id="d-com" placeholder="Комментарий, Enter сохранит" aria-label="Комментарий"></footer>`}</aside>`;
  if(com&&$('d-com'))$('d-com').value=com;if(ask&&$('d-ai'))$('d-ai').value=ask;
  $('tmain').scrollTop=y;if($('log'))$('log').scrollTop=1e6;aiMark();drawAi();
  if(fid)E.querySelector(`[data-pick=${fid}]`)?.focus();
}
function openTask(id){document.activeElement?.closest?.('#tbox')&&document.activeElement.blur();if(openId!==id){comTo.clear();aiTab=fresh().some(m=>m.n===topics.get(id)?.num)}openId=id;cover('pal',false);cover('task',true);drawTask(true);if(!$('tbox').contains(document.activeElement)){$('tbox').tabIndex=-1;$('tbox').focus({preventScroll:true})}}
function closeTask(){if($('tbox').contains(document.activeElement))document.activeElement.blur();openId=null;cover('task',false);render()}
function openMake(set){
  if(!loaded)return warn('Данные ещё не загрузились, подожди немного.');
  draft={id:'new',title:'',gist:'',need:'Сделать',who:[myId()].filter(Boolean),ctl:nextWork(),due:'',pr:'',project:'',...preset(),...set};
  if(set&&'who'in set&&set.who[0]!==myId()&&set.who.length&&!set.need)draft.need=WAIT;
  if(draft.need===WAIT&&!(set&&'who'in set))draft.who=[];
  cover('make',true);drawMake();$('m-title').focus();
}
function drawMake(){
  const a=document.activeElement?.id,t=draft;if($('m-title')){t.title=$('make').hidden?t.title:$('m-title').value||t.title;t.gist=$('m-gist').value||t.gist}
  $('mbox').innerHTML=`<h2>Новая задача</h2><input class="big" id="m-title" placeholder="Что нужно сделать?" aria-label="Название" value="${esc(t.title)}" autocomplete="off"><textarea id="m-gist" rows="2" placeholder="Суть одной строкой, если нужно" aria-label="Суть">${esc(t.gist)}</textarea>
  <div class="f">${P.need(t)}${P.who(t,1)}${P.project(t)}${P.ctl(t)}${P.due(t)}${P.pr(t)}</div><div class="end"><span class="soft">Enter создаёт задачу</span><button type="button" class="btn" data-act="nomake">Отмена</button><button class="btn main">Создать</button></div>`;
  if(a==='m-title'||a==='m-gist')$(a).focus();
}
const closeMake=()=>{draft=null;$('mbox').innerHTML='';cover('make',false)};

/* quick search and commands */
let pi2=0;
function drawPal(){
  const q=words($('pq2').value),hit=s=>q.every(w=>s.toLowerCase().includes(w)),isNum=t=>q.length===1&&q[0].replace(/^p-/,'').trim()===String(t.num);
  const cmd=[['Новая задача','plus','make','N'],...[['today','Сегодня','home'],...Object.entries(V).map(([k,x])=>[k,x[0],x[1]]),['chat','Чат с Claude','reply'],['out','Исходящие','send'],['log','Лог событий','clock'],['people','Люди','people'],['closed','Закрыто','done']].map(([k,n,i])=>['Открыть: '+n,i,'nav','',k])].filter(c=>hit(c[0]));
  const L=(q.length?all().filter(t=>(h=>q.every(w=>h.includes(w)))(hay(t))).sort((a,b)=>isNum(b)-isNum(a)||(b.open!==false)-(a.open!==false)||hit(b.title)-hit(a.title)||smart(a,b)):pickToday()).slice(0,q.length?12:5);
  const S=[[q.length?'Задачи':'На сегодня',L.map(t=>`<button class="it" data-act="open" data-id="${esc(t.id)}"><i class="sq" style="--c:${pcolor(t.project)}"></i><span class="ell">${numTag(t)}${esc(t.title)}</span><em>${t.open===false?'Закрыта':esc(t.need)}</em></button>`)],
   ['Проекты',q.length?projects().map((p,i)=>[p,i]).filter(x=>hit(x[0])).map(([p,i])=>`<button class="it" data-act="nav" data-v="p-${i+1}">${pi(p)}${esc(p)}</button>`):[]],
   ['Люди',q.length?[...people].filter(([,p])=>hit([p.name,p.job].join(' '))).slice(0,6).map(([i,p])=>`<button class="it" data-act="person" data-v="${esc(i)}">${av(i)}<span class="ell">${esc(p.name)}</span><em>${esc(p.job)}</em></button>`):[]],
   ['Команды',cmd.map(([n,i,a,k,v])=>`<button class="it" data-act="${a}" ${v?`data-v="${v}"`:''}>${ic(i)}${n}${k?`<em><kbd>${k}</kbd></em>`:''}</button>`)]].filter(s=>s[1].length);
  $('plist').innerHTML=S.map(s=>`<h3>${s[0]}</h3>`+s[1].join('')).join('')||'<div class="state"><h2>Ничего не нашлось</h2><p>Попробуй другое слово.</p></div>';
  pi2=0;markPal();
}
function markPal(){const l=[...$('plist').querySelectorAll('.it')];pi2=Math.max(0,Math.min(pi2,l.length-1));l.forEach((e,i)=>e.classList.toggle('cur',i===pi2));l[pi2]?.scrollIntoView({block:'nearest'})}
function openPal(){if(!loaded)return;cover('pal',true);$('pq2').value='';drawPal();$('pq2').focus()}

/* pickers */
const pop=$('pop');let lastAnchor=null,shutAt=0;
pop.addEventListener('toggle',e=>{if(e.newState==='closed'){shutAt=performance.now();pick=null}});
function place(x){const a=x.getBoundingClientRect?x.getBoundingClientRect():x,w=pop.offsetWidth,h=pop.offsetHeight;
  pop.style.left=Math.max(8,Math.min(a.left,innerWidth-w-8))+'px';pop.style.top=(a.bottom+4+h>innerHeight-8?Math.max(8,a.top-h-4):a.bottom+4)+'px'}
function show(anchor,html,p){if(pop.matches(':popover-open'))pop.hidePopover();pop.innerHTML=html;pop.showPopover();lastAnchor=anchor;place(anchor);
  // the toggle event of the previous popover fires later and would clear pick
  setTimeout(()=>{if(pop.matches(':popover-open'))pick=p},0);pick=p}
function calendar(m,s){
  const f=new Date(m.getFullYear(),m.getMonth(),1),d0=new Date(f);d0.setDate(1-(f.getDay()+6)%7);let h='';
  for(let i=0;i<42;i++){const d=new Date(d0);d.setDate(d0.getDate()+i);const x=iso(d);h+=`<button data-set="${x}" class="${x===today()?'now ':''}${x===s?'set ':''}${d.getMonth()!==m.getMonth()?'off':''}" aria-label="${d.getDate()} ${MON[d.getMonth()]}">${d.getDate()}</button>`}
  return`<button data-cal="-1" aria-label="Предыдущий месяц">${ic('left')}</button><span class="m">${MONF[m.getMonth()]} ${m.getFullYear()}</span><button data-cal="1" aria-label="Следующий месяц">${ic('right')}</button>${WS.map(x=>`<span class="soft">${x}</span>`).join('')}${h}`;
}
const opt=(on,v,inner)=>`<button class="it" data-set="${esc(v)}" aria-selected="${!!on}">${inner}${on?`<span class="ok">${ic('do')}</span>`:''}</button>`;
function peopleList(q){
  const cur=pick.ids.length===1?who(T(pick.ids[0])):[],n={};live().forEach(x=>who(x).forEach(i=>n[i]=(n[i]||0)+1));q=words(q);
  return[...people].filter(([,p])=>q.every(w=>[p.name,p.job,p.dept].join(' ').toLowerCase().includes(w))).sort((a,b)=>cur.includes(b[0])-cur.includes(a[0])||(b[1].me|0)-(a[1].me|0)||(n[b[0]]||0)-(n[a[0]]||0)||a[1].name.localeCompare(b[1].name)).slice(0,40)
   .map(([i,p])=>{const on=cur.includes(i);return`<div class="ppl"><button class="it" data-set="${esc(i)}" aria-selected="${on}">${av(i)}<span><span>${esc(p.me?p.name+' (я)':p.name)}</span><br><span class="soft" style="font-size:13px">${esc(p.job||p.dept)}</span></span></button>${pick.ids.length===1?`<button class="ib" data-plus="${esc(i)}" aria-label="${on?'Убрать':'Добавить ещё'}: ${esc(p.name)}" title="${on?'Убрать':'Добавить вместе с остальными'}">${ic(on?'x':'plus')}</button>`:''}</div>`}).join('')||'<p class="soft" style="padding:8px">Никого не нашлось. Добавить можно в разделе «Люди».</p>';
}
function openPick(kind,ids,anchor){
  if(anchor===lastAnchor&&performance.now()-shutAt<250)return;
  const t=ids.length===1?T(ids[0]):{},p={kind,ids};let h='';
  if(kind==='pr')h=Object.entries(PR).map(([x,c])=>opt(t.pr===x,x,flag(c)+x)).join('')+'<hr>'+opt(false,'',flag('#b9b7c6')+'Без приоритета');
  else if(kind==='need')h=Object.keys(NEED).map(n=>opt(t.need===n,n,pill(n))).join('')+(ids[0]==='new'?'':`<hr><button class="it" data-end="1">${ic('done')}Закрыть задачу</button>`);
  else if(kind==='project')h=projects().map(x=>opt(t.project===x,x,pi(x)+esc(x))).join('');
  else if(kind==='who')h='<input id="pq" placeholder="Имя, должность или отдел" aria-label="Найти человека" style="margin-bottom:5px"><div id="pl" style="width:330px;max-width:80vw"></div>';
  else h=`<h3>${kind==='ctl'?'Контроль: когда вернуться к задаче':'Крайний срок: когда должно быть готово'}</h3><div class="dates"><div>${[['Сегодня',today()],['Завтра',shift(1)],['В понедельник',monday()],['Через неделю',shift(7)],['Через 2 недели',shift(14)]].map(([n,d])=>`<button class="it" data-set="${d}">${n}<em>${dm(d)}, ${WS[(dt(d).getDay()+6)%7]}</em></button>`).join('')}<hr><button class="it" data-set="">${ic('x')}Убрать дату</button></div><div class="cal" id="cal"></div></div>`;
  show(anchor,h,p);
  if(kind==='who'){$('pl').innerHTML=peopleList('');place(anchor);$('pq').focus()}
  if(kind==='ctl'||kind==='due'){p.m=okDate(t[kind])?dt(t[kind]):new Date();p.v=t[kind];$('cal').innerHTML=calendar(p.m,p.v);place(anchor)}
}
// handing a task over moves it to «Ждём других», and taking it back returns it to my list
const whoPatch=(t,l)=>{const me=myId(),p={who:l};if(l.length&&!l.includes(me)&&t.need!==WAIT)p.need=WAIT;else if(l.includes(me)&&!who(t).includes(me)&&t.need===WAIT)p.need='Сделать';return p};
function setWho(ids,l){const m=l.length&&!l.includes(myId())?'Теперь ждём: '+l.map(surname).join(', '):'Ответственный: '+(l.map(pname).join(', ')||'не назначен');commit(ids.map(i=>[i,whoPatch(T(i),l)]),m)}
function setField(ids,k,v){
  if(k==='who')return setWho(ids,[v]);
  commit(ids.map(i=>[i,{[k]:v}]),(LABEL[k]||'')+': '+(k==='ctl'||k==='due'?fmt(v).toLowerCase()||'без даты':v||'нет'));
  const id=ids[0];
  if(k==='need'&&v===WAIT&&ids.length===1&&who(T(id)).every(i=>i===myId()))setTimeout(()=>{const a=[...document.querySelectorAll(`[data-pick=who][data-id="${CSS.escape(id)}"]`)].filter(e=>e.offsetParent).pop();if(a)openPick('who',[id],a)},30);
}
pop.addEventListener('input',e=>{if(e.target.id==='pq')$('pl').innerHTML=peopleList(e.target.value)});
pop.addEventListener('keydown',e=>{
  if(e.key==='Enter'&&e.target.id==='pq'){e.preventDefault();pop.querySelector('[data-set]')?.click()}
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){const l=[...pop.querySelectorAll('button.it,a.it')],i=l.indexOf(document.activeElement);e.preventDefault();l[(i+(e.key==='ArrowDown'?1:-1)+l.length)%l.length]?.focus()}
});
pop.addEventListener('click',e=>{
  const g=s=>e.target.closest(s);let b;
  if(b=g('[data-cal]')){pick.m=new Date(pick.m.getFullYear(),pick.m.getMonth()+ +b.dataset.cal,1);$('cal').innerHTML=calendar(pick.m,pick.v);return}
  if(b=g('[data-plus]')){const i=b.dataset.plus,id=pick.ids[0],w=who(T(id));setWho([id],w.includes(i)?w.filter(x=>x!==i):[...w,i]);$('pl').innerHTML=peopleList($('pq').value);return}
  if(b=g('[data-end]')){const{ids}=pick;pop.hidePopover();return finish(ids)}
  if(b=g('[data-ui]')){const[k,v]=[b.dataset.ui,b.dataset.v];ui[k]=k[0]==='f'&&ui[k]===v?'':v;keep();pop.hidePopover();return render(true)}
  if(b=g('[data-set]')){const{ids,kind}=pick;pop.hidePopover();return setField(ids,kind,b.dataset.set)}
  if(b=g('[data-act]')){const id=pick?.ids?.[0];pop.hidePopover();ACT[b.dataset.act]?.(b.dataset.id||id,b,e)}
});
const mopt=(k,v,on,inner)=>`<button class="it" data-ui="${k}" data-v="${esc(v)}" aria-selected="${!!on}">${inner}${on?`<span class="ok">${ic('do')}</span>`:''}</button>`;
function menu(kind,a){
  if(a===lastAnchor&&performance.now()-shutAt<250)return;
  if(kind==='group')return show(a,Object.entries(GROUP).map(([k,n])=>mopt(gkey(view()),k,ui[gkey(view())]===k,n)).join(''));
  if(kind==='sort')return show(a,Object.entries(SORT).map(([k,x])=>mopt('sort',k,ui.sort===k,x[0])).join(''));
  if(kind==='fCtl'||kind==='fDue'){const f=kind==='fCtl'?bucket:dueBucket,L=live().filter(view().f);return show(a,`<h3>${kind==='fCtl'?'Контроль: когда вернуться к задаче':'Крайний срок: когда должно быть готово'}</h3>`+(kind==='fCtl'?BC:BD).map(x=>mopt(kind,x,ui[kind]===x,x+(ui[kind]===x?'':`<em>${L.filter(t=>f(t)===x).length}</em>`))).join(''))}
  const n={};live().forEach(t=>who(t).forEach(i=>n[i]=(n[i]||0)+1));
  show(a,'<h3>Действие</h3>'+Object.keys(NEED).map(x=>mopt('fNeed',x,ui.fNeed===x,pill(x))).join('')+'<h3>Где заведена</h3>'+Object.entries(TR).flatMap(([k,x])=>[x.yes,x.no].map(y=>mopt(x.f,y,ui[x.f]===y,ic(y===x.yes?k:'x')+y))).join('')+'<h3>Приоритет</h3>'+[...Object.keys(PR),'-'].map(x=>mopt('fPr',x,ui.fPr===x,flag(PR[x]||'#b9b7c6')+(x==='-'?'Без приоритета':x))).join('')+'<h3>Кто</h3>'+Object.keys(n).sort((x,y)=>n[y]-n[x]).map(i=>mopt('fWho',i,ui.fWho===i,av(i)+esc(pname(i))+(ui.fWho===i?'':`<em>${n[i]}</em>`))).join(''));
}
function more(id,anchor){
  show(anchor,[['open','tasks','Открыть'],['rename','pen','Переименовать'],['tomorrow','next','Контроль: следующий рабочий день'],['week','cal','Контроль: через неделю'],['sel','do',sel.has(id)?'Снять выбор':'Выбрать']].map(([a,i,n])=>`<button class="it" data-act="${a}">${ic(i)}${n}</button>`).join('')+`<hr><button class="it" data-act="done">${ic('done')}Закрыть задачу</button>`,{ids:[id]});
}

/* actions */
const outDraw=()=>{document.activeElement?.closest?.('.oi')&&document.activeElement.blur();render(true);if(openId)drawTask(true)};
const ACT={
  aside:(_,b)=>{aiTab=!!b.dataset.v;drawTask(true);$(aiTab?'d-ai':'d-com')?.focus()},aisend:(_,b)=>askClaude($(b.dataset.v)),ask:id=>{openTask(id);aiTab=true;drawTask(true);$('d-ai').focus()},
  open:id=>openTask(id),go:(_,b)=>b.dataset.v&&openTask(b.dataset.v),hide:closeTask,
  copynum:id=>{const n=num(topics.get(id));(navigator.clipboard?.writeText(n)||Promise.reject()).then(()=>toast('Скопировано: '+n,1),()=>toast('Номер задачи: '+n,1))},
  outnew:(_,b)=>{const t=topics.get(openId),l=active(t).find(l=>l.u===b.dataset.u),[i]=propose(t,l,b.dataset.v,b.dataset.v==='due'?{due:t.due||''}:{});render();drawTask(true);$('tbox').querySelector(`[data-out="${i}"] [data-of]`)?.focus()},
  outgo:(_,b)=>{const E=b.closest('.oi'),id=E.dataset.out,o={...out.get(id)};E.querySelectorAll('[data-of]').forEach(f=>o[f.dataset.of]=f.value.trim());
    const no=o.act==='comment'&&!o.text?'Напиши текст':o.act==='due'&&!okDate(o.due)?'Выбери новый срок':o.act==='due'&&o.sys==='feat'&&!o.text?'Для feat нужна причина переноса':'';
    if(no){toast(no,1);return[...E.querySelectorAll('[data-of]')].find(f=>!f.value.trim())?.focus()}
    putOut(id,{text:o.text,due:o.due||'',state:'queued',res:''});outDraw();toast('В очереди. Напиши Claude «разнеси»',1)},
  outtg:(_,b,e)=>{const E=b.closest('.oi'),f=E.querySelector('[data-of=text]'),x=f.value.trim();if(!x){e.preventDefault();toast('Напиши текст',1);return f.focus()}
    putOut(E.dataset.out,{text:x});(navigator.clipboard?.writeText(x)||Promise.reject()).then(()=>toast('Текст скопирован. Вставь его в чат и отправь',1),()=>toast('Скопировать не вышло, выдели текст вручную',1))},
  outsent:(_,b)=>{const E=b.closest('.oi');putOut(E.dataset.out,{text:E.querySelector('[data-of=text]').value.trim(),state:'done',res:'Отправлено тобой, '+dm(today())});outDraw()},
  outedit:(_,b)=>{putOut(b.closest('.oi').dataset.out,{state:'draft'});outDraw()},outskip:(_,b)=>{putOut(b.closest('.oi').dataset.out,{state:'skip'});outDraw()},
  comto:(_,b)=>{const u=b.dataset.v;comTo.has(u)?comTo.delete(u):comTo.add(u);b.setAttribute('aria-pressed',comTo.has(u));$('d-com').focus()},
  done:id=>finish([id]),reopen:id=>change(id,{open:true,closedAt:''},'Задача снова в работе'),keep:id=>change(id,{tidy:''},'Задача остаётся в своде'),
  tomorrow:id=>change(id,{ctl:nextWork()},'Контроль: '+fmt(nextWork()).toLowerCase()),week:id=>change(id,{ctl:shift(7)},'Контроль: '+fmt(shift(7))),
  rename:id=>{renameId=id;render(true);const i=$('ren');if(i){i.focus();i.select()}},
  more:(id,b)=>more(id,b),
  sel:(id,b,e)=>{const on=!sel.has(id);if(e?.shiftKey&&lastSel&&order1.includes(lastSel)){const[a,z]=[order1.indexOf(lastSel),order1.indexOf(id)].sort((x,y)=>x-y);order1.slice(a,z+1).forEach(i=>on?sel.add(i):sel.delete(i))}else on?sel.add(id):sel.delete(id);lastSel=id;render(true)},
  unsel:()=>{sel.clear();render(true)},bulkdone:()=>finish([...sel]),
  logsrc:(_,b)=>{LG.src=b.dataset.v;LG.max=300;$('body').scrollTop=0;render(true)},logmore:()=>{if(LG.ev.length>LG.max)LG.max+=300;else LG.months++;render(true)},
  mode:(_,b)=>{ui.mode=b.dataset.v;keep();render(true)},desc:()=>{ui.desc=!ui.desc;keep();render(true)},slim:()=>{ui.slim=!ui.slim;keep();render(true)},
  sort:(_,b)=>{ui.sort=ui.sort===b.dataset.v?'smart':b.dataset.v;keep();render(true)},
  menu:(_,b)=>menu(b.dataset.v,b),nofilter:()=>{ui.fNeed=ui.fWho=ui.fPr=ui.fJira=ui.fFeat=ui.fCtl=ui.fDue='';keep();render(true)},
  fold:(_,b)=>{ui.shut[b.dataset.key]=b.getAttribute('aria-expanded')==='true';keep();render(true)},
  person:(_,b)=>{cover('pal',false);ui.fNeed=ui.fPr=ui.fJira=ui.fFeat=ui.fCtl=ui.fDue='';ui.fWho=b.dataset.v;ui.mode='list';keep();if(location.hash==='#list')render(true);else location.hash='list'},
  nav:(_,b)=>{cover('pal',false);location.hash=b.dataset.v},
  make:(_,b)=>{cover('pal',false);openMake(b?.dataset.set?JSON.parse(b.dataset.set):undefined)},nomake:closeMake,palette:openPal,
  month:(_,b)=>{const n=+b.dataset.v;calM=n?new Date(calM.getFullYear(),calM.getMonth(),calM.getDate()+28*n):new Date();render(true)},calf:(_,b)=>{ui.calF=b.dataset.v;keep();render(true)},
  day:(_,b)=>{const x=b.dataset.v;show(b,`<h3>${dm(x)}</h3>`+order1.map(T).filter(t=>t?.[ui.calF]===x).sort(smart).map(t=>`<button class="it" data-act="open" data-id="${esc(t.id)}"><i class="sq" style="--c:${nc(t.need)}"></i>${esc(t.title)}</button>`).join(''),{ids:[]})},
  views:(_,b)=>show(b,[...Object.entries(V).map(([k,x])=>[k,ic(x[1])+x[0]]),...projects().map((p,i)=>['p-'+(i+1),pi(p)+esc(p)])].map(([k,h])=>`<button class="it" data-act="nav" data-v="${k}">${h}</button>`).join(''),{ids:[]}),
  mail:(id,b)=>{const s=topics.get(id).mails[b.dataset.v].s.replace(/^((re|fw|fwd|ha)\s*:\s*)+/i,'').trim();
    (navigator.clipboard?.writeText(s)||Promise.reject()).then(()=>'Тема письма скопирована',()=>'Тема письма: '+s).then(x=>show(b,`<p style="padding:6px 10px;max-width:300px">${esc(x)}. Открой поиск Outlook, вставь её и нажми Enter.</p><a class="it" href="${OWA}" target="_blank" rel="noopener">${ic('mail')}Открыть поиск Outlook</a>`))}
};
let held=false,down=false;
// do not swap elements between press and release, or the click is lost
addEventListener('pointerdown',()=>down=true,true);
for(const e of['pointerup','pointercancel','dragend'])addEventListener(e,()=>setTimeout(()=>{down=false;if(held)render();if($('tbox').stale)drawTask()},0),true);
// address #36 opens the card P-36
function byHash(){const n=/^#(\d+)$/.exec(location.hash)?.[1];if(!n||!loaded)return false;
  setHash('list');const t=all().find(t=>t.num===+n);render(true);t?openTask(t.id):toast('Задачи P-'+n+' нет',1);return true}
const setHash=h=>window.history.replaceState(null,'','#'+h);
addEventListener('hashchange',()=>{if(byHash())return;sel.clear();$('body').scrollTop=0;render(true)});
document.addEventListener('click',e=>{
  if(pop.contains(e.target))return;
  const x=e.target,k=x.closest('[data-pick]');if(k)return openPick(k.dataset.pick,[k.dataset.id],k);
  const u=x.closest('[data-bulk]');if(u)return openPick(u.dataset.bulk,[...sel],u);
  const b=x.closest('[data-act]'),id=x.closest('[data-id]')?.dataset.id;
  if(b)return ACT[b.dataset.act]?.(id,b,e);
  if(OV.includes(x.id))return x.id==='task'?closeTask():x.id==='make'?closeMake():cover('pal',false);
  if(x.closest('.row,.card')&&!x.closest('input,.why'))openTask(id);
});
document.addEventListener('contextmenu',e=>{const r=e.target.closest('.row,.card,.ev[data-id]');if(!r)return;e.preventDefault();down=false;more(r.dataset.id,{left:e.clientX,top:e.clientY,bottom:e.clientY})});
document.addEventListener('dblclick',e=>{const n=e.target.closest('.row .name');if(n&&!openId)ACT.rename(n.closest('[data-id]').dataset.id)});
document.addEventListener('change',e=>{
  const of=e.target.dataset?.of,oi=of&&e.target.closest('.oi')?.dataset.out;if(oi){if(out.get(oi)?.state==='draft')putOut(oi,{[of]:e.target.value.trim()});return}
  const f=e.target.dataset?.f;if(!f)return;
  if(e.target.id==='ren')renameId=null;
  const id=e.target.closest('[data-id]')?.dataset.id,v=e.target.value.trim();
  if(f==='title'&&!v){e.target.value=topics.get(id).title;return}
  change(id,{[f]:v},'Сохранено');
});
document.addEventListener('focusout',e=>{
  if(e.target.id==='ren'){renameId=null;setTimeout(()=>render(),0)}
  setTimeout(()=>{if(!down&&$('tbox').stale)drawTask()},150);
});
document.addEventListener('keydown',e=>{
  const x=e.target,v=(x.value||'').trim(),typing=/INPUT|TEXTAREA/.test(x.tagName),mod=e.ctrlKey||e.metaKey,any=OV.some(o=>!$(o).hidden);
  if(mod&&e.code==='KeyK'){e.preventDefault();if($('pal').hidden)openPal();else cover('pal',false);return}
  if(!$('pal').hidden){
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();pi2+=e.key==='ArrowDown'?1:-1;markPal()}
    else if(e.key==='Enter'){e.preventDefault();$('plist').querySelector('.cur')?.click()}
    else if(e.key==='Escape')cover('pal',false);
    return;
  }
  if(e.key==='Enter'&&x.dataset?.add&&v){x.value='';create({...JSON.parse(x.dataset.add),title:v})}
  else if(e.key==='Enter'&&x.id==='ren'){x.blur()}
  else if(e.key==='Escape'&&x.id==='ren'){x.value=topics.get(renameId).title;x.blur()}
  else if(e.key==='Enter'&&x.id==='d-com'&&v){const t=topics.get(openId);x.value='';x.blur();change(openId,{log:[...(t.log||[]),{at:today(),text:v,say:true}]},comTo.size?'Комментарий добавлен и стоит в «Исходящих»':'Комментарий добавлен');
    const sent=active(t).filter(l=>comTo.has(l.u)).map(l=>propose(t,l,'comment',{text:v},l.sys==='tg'?'draft':'queued'));if(sent.length)history.at(-1).outs.push(...sent);comTo.clear();render();setTimeout(()=>$('d-com')?.focus(),60)}
  else if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&(x.id==='d-ai'||x.id==='c-in')){e.preventDefault();askClaude(x)}
  else if(e.key==='Enter'&&x.id==='d-link'&&v){
    if(!/^https:\/\//.test(v))return toast('Ссылка должна начинаться с https://',1);
    const j=/browse\/([\w-]+)/.exec(v)?.[1],f=/tasks\/(\d+)/.exec(v)?.[1],t=j||(f?'feat #'+f:/\/owa\//.test(v)?'Письмо в Outlook':'Ссылка');
    x.value='';x.blur();change(openId,{links:[...(topics.get(openId).links||[]),{t,u:v}]},'Ссылка добавлена')}
  else if(e.key==='Escape'&&!pop.matches(':popover-open')){if(!$('make').hidden)closeMake();else if(openId)closeTask();else if(sel.size)ACT.unsel()}
  else if(e.key==='Enter'&&x.matches?.('b[role=button]'))x.click();
  else if(mod&&e.code==='KeyZ'&&!typing){e.preventDefault();undo()}
  else if(!typing&&!mod&&!e.altKey&&!any&&!pop.matches(':popover-open')&&loaded){
    if(e.code==='KeyN'){e.preventDefault();openMake()}
    else if(e.key==='/'&&$('q')){e.preventDefault();$('q').focus()}
  }
});
document.addEventListener('submit',async e=>{
  e.preventDefault();
  if(e.target.id==='mbox'){const v=$('m-title').value.trim();if(!v)return $('m-title').focus();const{id,...t}=draft;t.title=v;t.gist=$('m-gist').value.trim();closeMake();return create(t)}
  if(e.target.id!=='pform')return;
  const n=$('pn').value.trim(),m=$('pe').value.trim(),j=$('pj').value.trim();if(!n)return $('pn').focus();
  const ref=db.collection('people').doc();document.activeElement.blur();
  try{await ref.set({name:n,job:j,email:m,kind:'ext'});toast('Добавлено в справочник: '+n,1)}catch{warn('Человек не сохранился, попробуй ещё раз.')}
});
document.addEventListener('input',e=>{if(e.target.id==='q'){if(view().k==='log'){LG.q=e.target.value;LG.max=300}else ui.q=e.target.value;render(true)}else if(e.target.id==='pq2')drawPal()});
/* drag between board columns and calendar days */
let drag=null;const unmark=c=>document.querySelectorAll('.over').forEach(x=>x!==c&&x.classList.remove('over'));
document.addEventListener('dragstart',e=>{const c=e.target.closest?.('.card,.ev[data-id]');if(c){drag=c.dataset.id;c.classList.add('drag');e.dataTransfer.effectAllowed='move';e.dataTransfer.setData('text/plain',drag)}});
document.addEventListener('dragover',e=>{const c=e.target.closest?.('.col,.day');unmark(c);if(c&&drag&&(c.dataset.day||boards[c.dataset.col]?.[2].set)){e.preventDefault();c.classList.add('over')}});
document.addEventListener('drop',e=>{const c=e.target.closest?.('.col,.day');if(!c||!drag)return;e.preventDefault();const id=drag;drag=null;down=false;unmark();
  if(c.dataset.day)return setField([id],ui.calF,c.dataset.day);
  const s=boards[c.dataset.col][2].set;if(!s)return;const[k,v]=Object.entries(s)[0];k==='who'?setWho([id],v):setField([id],k,v)});
document.addEventListener('dragend',()=>{drag=null;unmark();document.querySelectorAll('.drag').forEach(x=>x.classList.remove('drag'))});
$('undo').addEventListener('click',undo);
document.addEventListener('visibilitychange',()=>{if(loaded)look()});
let day=today();setInterval(()=>{if(day!==today()){day=today();render()}},60000);

/* data */
async function start(kept){
  const slow=setTimeout(()=>{if(!loaded)$('body').innerHTML='<div class="state"><h2>Данные пока не отвечают</h2><p>Страница продолжает пробовать. Если это надолго, проверь соединение и обнови страницу.</p></div>';else warn('Связи с базой нет, данные могут быть устаревшими.')},10000);
  db=await window.claude?.use?.('db')??null;
  if(!db){clearTimeout(slow);$('body').innerHTML='<div class="state"><h2>Данные недоступны</h2><p>Задачи видны только владельцу страницы. Обнови страницу и войди снова.</p></div>';return}
  const fail=()=>{clearTimeout(slow);warn('Связь с базой потеряна. Обнови страницу, прежде чем продолжать.')};
  const redraw=()=>{render();if(openId)drawTask()};
  db.doc('meta/info').onSnapshot(s=>{meta=s.exists?s.data():{};OWA=/^https:/.test(meta.owa)?meta.owa:'';redraw()},()=>{});
  db.collection('meta').limit(1000).onSnapshot(s=>{out=new Map(s.docs.filter(d=>d.id.startsWith('out-')).map(d=>[d.id,d.data()]));redraw()},()=>{});
  db.collection('people').limit(1000).onSnapshot(s=>{if(s.metadata.fromCache&&!s.docs.length)return;people=new Map(s.docs.map(d=>[d.id,d.data()]));redraw()},()=>{});
  db.collection('topics').limit(1000).onSnapshot(s=>{
    if(!s.metadata.fromCache){clearTimeout(slow);if(!$('warn').textContent.startsWith('Последняя'))warn('')}
    else if(!s.docs.length)return;
    topics=new Map(s.docs.map(d=>[d.id,{...d.data(),id:d.id}]));
    const first=!loaded;loaded=true;redraw();if(first){db.chat.watch(chatNews);byHash()}
    if(first&&kept){if(kept.row&&topics.has(kept.row[0]))change(kept.row[0],{[kept.row[1]]:kept.row[2]});if(kept.open&&topics.has(kept.open))openTask(kept.open);if(kept.draft){openMake(kept.draft);drawMake()}}
  },fail);
}
const hot=window.claude?.hot;
hot?.snapshot?.(()=>{const e=document.activeElement,id=e?.dataset?.f&&e.closest('[data-id]')?.dataset.id;return{open:openId,row:id?[id,e.dataset.f,e.value.trim()]:null,draft:draft?{...draft,title:$('m-title')?.value||'',gist:$('m-gist')?.value||''}:null}});
if(hot?.ready)hot.ready(start);else start(hot?.data);
}
