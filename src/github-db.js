// Gives the page the same small database interface it had on claude.ai.
// Storage: one JSON file in a private GitHub repository; every save is a commit.
(() => {
  const REPO = 'headecom5el/pult-data', FILE = 'data.json', KEY = 'pult.token';
  const URL_ = `https://api.github.com/repos/${REPO}/contents/${FILE}`;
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

  async function call(method = 'GET', body, headers = {}) {
    const r = await fetch(URL_, { method, cache: 'no-store', referrerPolicy: 'no-referrer', body: body && JSON.stringify(body),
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
        const message = [...new Set(ops.map((p) => `${p.col === 'topics' ? 'P-' + next.topics[p.id].num : p.id}: ${Object.keys(p.patch).filter((k) => k !== 'log').join(', ')}`))].join('; ').slice(0, 200);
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
