// Семейный бюджет — сервер для Render (Node.js + PostgreSQL).
// Без DATABASE_URL данные хранятся в файле data.json (для локального запуска).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.FAMILY_PASSWORD || '';
const COLS = ['accounts', 'categories', 'tx', 'plans', 'settings', 'rules'];
const CURS = ['UAH', 'EUR', 'USD', 'PLN'];
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const STATIC = {
  '/manifest.webmanifest': 'application/manifest+json; charset=utf-8',
  '/icon-192.png': 'image/png',
  '/icon-512.png': 'image/png',
  '/sw.js': 'text/javascript; charset=utf-8',
};
const FILES = Object.fromEntries(Object.keys(STATIC).map(p => [p, fs.readFileSync(path.join(__dirname, 'public', p.slice(1)))]));

const DEFAULTS = {
  accounts: [
    ['cash', { name: 'Наличные', type: 'cash', initial: 0, order: 1 }],
    ['card1', { name: 'Основная карта', type: 'card', initial: 0, order: 2 }],
    ['card2', { name: 'Вторая карта', type: 'card', initial: 0, order: 3 }],
  ],
  categories: [
    'Продукты', 'Кафе и рестораны', 'Транспорт и авто', 'Коммунальные услуги', 'Связь и интернет',
    'Здоровье и аптека', 'Одежда и обувь', 'Дети', 'Дом и быт', 'Развлечения', 'Подарки', 'Прочие расходы',
  ].map((name, i) => ['e' + String(i + 1).padStart(2, '0'), { name, kind: 'expense', order: i + 1 }])
    .concat(['Зарплата', 'Подработка', 'Кэшбэк и проценты', 'Подарки', 'Прочие доходы']
      .map((name, i) => ['i' + String(i + 1).padStart(2, '0'), { name, kind: 'income', order: 20 + i }])),
  settings: [['rates', { UAH: 1, EUR: 51.7, USD: 44.5, PLN: 12, source: 'default', updatedAt: 0 }]],
};

// ---------- хранилище ----------
let store;
if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  // Внутренний адрес Render (dpg-xxxx-a) и localhost — без SSL; внешний адрес — с SSL.
  let host = '';
  try { host = new URL(process.env.DATABASE_URL).hostname; } catch (e) {}
  const local = !host.includes('.') || host === '127.0.0.1' || process.env.PGSSL === 'off';
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false } });
  store = {
    async init() {
      await pool.query(`CREATE TABLE IF NOT EXISTS docs (
        col TEXT NOT NULL, id TEXT NOT NULL, data JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (col, id))`);
      for (const col of Object.keys(DEFAULTS)) {
        const { rows } = await pool.query('SELECT count(*)::int AS n FROM docs WHERE col=$1', [col]);
        if (rows[0].n === 0) for (const [id, d] of DEFAULTS[col]) await this.put(col, id, d);
      }
    },
    async all() {
      const { rows } = await pool.query('SELECT col, id, data FROM docs');
      const out = Object.fromEntries(COLS.map(c => [c, []]));
      for (const r of rows) if (out[r.col]) out[r.col].push({ id: r.id, ...r.data });
      return out;
    },
    async put(col, id, data) {
      await pool.query(`INSERT INTO docs (col, id, data) VALUES ($1,$2,$3)
        ON CONFLICT (col, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, [col, id, data]);
    },
    async del(col, id) { await pool.query('DELETE FROM docs WHERE col=$1 AND id=$2', [col, id]); },
    async get(col, id) { const { rows } = await pool.query('SELECT data FROM docs WHERE col=$1 AND id=$2', [col, id]); return rows[0] ? rows[0].data : null; },
    async putMany(col, entries) {
      for (let i = 0; i < entries.length; i += 400) {
        const part = entries.slice(i, i + 400), vals = [], args = [];
        part.forEach(([id, d], j) => { vals.push(`($${j * 3 + 1},$${j * 3 + 2},$${j * 3 + 3})`); args.push(col, id, d); });
        await pool.query(`INSERT INTO docs (col, id, data) VALUES ${vals.join(',')} ON CONFLICT (col, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, args);
      }
    },
  };
} else {
  const FILE = path.join(__dirname, 'data.json');
  let data = { accounts: {}, categories: {}, tx: {} };
  const flush = () => fs.writeFileSync(FILE, JSON.stringify(data));
  store = {
    async init() {
      if (fs.existsSync(FILE)) data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      for (const c of COLS) data[c] = data[c] || {};
      for (const col of Object.keys(DEFAULTS)) if (!Object.keys(data[col]).length) for (const [id, d] of DEFAULTS[col]) data[col][id] = d;
      flush();
    },
    async all() {
      const out = {};
      for (const c of COLS) out[c] = Object.entries(data[c] || {}).map(([id, d]) => ({ id, ...d }));
      return out;
    },
    async put(col, id, d) { data[col][id] = d; flush(); },
    async del(col, id) { delete data[col][id]; flush(); },
    async get(col, id) { return data[col] && data[col][id] ? JSON.parse(JSON.stringify(data[col][id])) : null; },
    async putMany(col, entries) { for (const [id, d] of entries) data[col][id] = d; flush(); },
  };
}

// ---------- проверка данных ----------
const str = (v, max) => String(v ?? '').slice(0, max);
const num = v => (Number.isFinite(+v) ? Math.round(+v * 100) / 100 : 0);
function clean(col, b) {
  if (col === 'accounts') return { name: str(b.name, 40) || 'Счёт', type: ['cash', 'card', 'savings', 'loan'].includes(b.type) ? b.type : 'card', currency: CURS.includes(b.currency) ? b.currency : 'UAH', initial: num(b.initial), order: num(b.order) || Date.now(), icon: str(b.icon, 16) };
  if (col === 'plans') {
    if (!/^\d{4}-\d\d$/.test(b.month) || !b.categoryId) return null;
    return { month: b.month, categoryId: str(b.categoryId, 64), amount: Math.abs(num(b.amount)) };
  }
  if (col === 'rules') {
    if (!b.merchant || !b.categoryId) return null;
    return { merchant: str(b.merchant, 80), categoryId: str(b.categoryId, 64) };
  }
  if (col === 'settings') {
    const r = { UAH: 1, source: str(b.source, 20), date: str(b.date, 20), updatedAt: num(b.updatedAt) || Date.now() };
    for (const c of ['EUR', 'USD', 'PLN']) { const v = num(b[c]); if (!(v > 0)) return null; r[c] = v; }
    return r;
  }
  if (col === 'categories') return { name: str(b.name, 60) || 'Категория', kind: b.kind === 'income' ? 'income' : 'expense', order: num(b.order) || Date.now(), icon: str(b.icon, 16) };
  const type = ['income', 'expense', 'transfer'].includes(b.type) ? b.type : null;
  const amount = Math.abs(num(b.amount));
  const date = /^\d{4}-\d\d-\d\d$/.test(b.date) ? b.date : null;
  if (!type || !amount || !date || !b.accountId) return null;
  return {
    type, amount, date, accountId: str(b.accountId, 64), toAccountId: str(b.toAccountId, 64), categoryId: str(b.categoryId, 64),
    note: str(b.note, 120), by: str(b.by, 40), via: str(b.via, 10), createdAt: num(b.createdAt) || Date.now(),
    toAmount: Math.abs(num(b.toAmount)), currency: CURS.includes(b.currency) ? b.currency : '',
  };
}

const mono = require('./mono')({ store, password: PASSWORD });

// ---------- HTTP ----------
const okKey = k => PASSWORD && k && k.length === PASSWORD.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(PASSWORD));
function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req, limit = 1e5) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > limit) { reject(new Error('too big')); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return send(res, 200, INDEX, 'text/html; charset=utf-8');
    if (p === '/healthz') return send(res, 200, { ok: true });
    if (req.method === 'GET' && FILES[p]) { res.writeHead(200, { 'Content-Type': STATIC[p], 'Cache-Control': 'public, max-age=3600' }); return res.end(FILES[p]); }
    if (p === mono.hookPath) {
      if (req.method === 'POST') { const body = await readBody(req).catch(() => null); send(res, 200, { ok: true }); return mono.handleWebhook(body); }
      return send(res, 200, { ok: true });
    }
    if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    if (!PASSWORD) return send(res, 500, { error: 'FAMILY_PASSWORD не задан на сервере' });
    if (!okKey(req.headers['x-family-key'] || '')) return send(res, 401, { error: 'Неверный пароль' });

    const [, , col, id] = p.split('/');
    if (req.method === 'GET' && col === 'state') return send(res, 200, await store.all());
    if (req.method === 'GET' && col === 'nbu') {
      try {
        const r = await fetch('https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?json', { signal: AbortSignal.timeout(8000) });
        const list = await r.json();
        const out = {};
        for (const x of list) if (['EUR', 'USD', 'PLN'].includes(x.cc)) { out[x.cc] = Math.round(x.rate * 10000) / 10000; out.date = x.exchangedate; }
        if (!out.EUR || !out.USD || !out.PLN) throw new Error('нет данных');
        return send(res, 200, out);
      } catch (e) { return send(res, 502, { error: 'сайт НБУ не ответил' }); }
    }
    if (col === 'mono') {
      if (req.method === 'GET') return send(res, 200, mono.status);
      if (req.method === 'POST') {
        if (!mono.configured()) return send(res, 400, { error: 'Не задана переменная MONO_TOKENS на Render' });
        if (mono.status.running) return send(res, 409, { error: 'Синхронизация уже идёт' });
        const b = await readBody(req).catch(() => ({}));
        mono.sync(Math.max(1, Math.min(31, +b.days || 31))).catch(e => console.error(e));
        return send(res, 202, { started: true, etaSec: mono.etaSec() });
      }
    }
    if (req.method === 'POST' && col === 'tx' && id === 'bulk') {
      const b = await readBody(req, 8e6);
      const items = Array.isArray(b.items) ? b.items.slice(0, 5000) : [];
      const all = await store.all();
      const entries = [];
      let bad = 0;
      for (const it of items) {
        if (it && it.mcc && !it.categoryId && it.type === 'expense') {
          const n = mono.mccName(+it.mcc);
          const c = all.categories.find(x => x.kind === 'expense' && x.name === n) || all.categories.find(x => x.kind === 'expense' && /^Прочие/.test(x.name));
          if (c) it.categoryId = c.id;
        }
        const d = it && clean('tx', it);
        if (!d || d.type === 'transfer') { bad++; continue; }
        d.via = 'import'; d.mcc = +it.mcc || 0;
        entries.push([crypto.randomUUID(), d]);
      }
      await store.putMany('tx', entries);
      return send(res, 200, { added: entries.length, bad });
    }
    if (!COLS.includes(col)) return send(res, 404, { error: 'not found' });
    if (req.method === 'PATCH' && (col === 'accounts' || col === 'categories') && id) {
      const b = await readBody(req);
      const cur = await store.get(col, id);
      if (!cur) return send(res, 404, { error: 'Не найдено' });
      if (b.name !== undefined) cur.name = str(b.name, col === 'categories' ? 60 : 40).trim() || cur.name;
      if (b.order !== undefined) cur.order = num(b.order);
      if (b.icon !== undefined) cur.icon = str(b.icon, 16);
      if (col === 'accounts') {
        if (b.type !== undefined) cur.type = ['cash', 'card', 'savings', 'loan'].includes(b.type) ? b.type : 'card';
        if (b.initial !== undefined) cur.initial = num(b.initial);
        if (b.currency !== undefined && CURS.includes(b.currency) && b.currency !== cur.currency) {
          const all = await store.all();
          if (all.tx.some(t => t.accountId === id || t.toAccountId === id)) return send(res, 409, { error: 'Нельзя сменить валюту: по счёту есть операции' });
          cur.currency = b.currency;
        }
      }
      await store.put(col, id, cur);
      return send(res, 200, { id, ...cur });
    }
    if (req.method === 'PATCH' && col === 'tx' && id) {
      const b = await readBody(req);
      const tx = await store.get('tx', id);
      if (!tx) return send(res, 404, { error: 'Операция не найдена' });
      const all = await store.all();
      const cat = all.categories.find(c => c.id === b.categoryId);
      if (!cat || cat.kind !== tx.type) return send(res, 400, { error: 'Неверная категория' });
      tx.categoryId = cat.id;
      await store.put('tx', id, tx);
      await mono.learn(tx, cat.id);
      return send(res, 200, { id, ...tx });
    }
    if (req.method === 'POST' && !id) {
      const d = clean(col, await readBody(req));
      if (!d) return send(res, 400, { error: 'Неверные данные' });
      const newId = crypto.randomUUID();
      await store.put(col, newId, d);
      return send(res, 201, { id: newId, ...d });
    }
    if (req.method === 'PUT' && id && (col === 'plans' || col === 'settings' || col === 'rules')) {
      if (!/^[\w.:@+~-]{1,120}$/.test(id) || (col === 'settings' && id !== 'rates')) return send(res, 400, { error: 'Неверный id' });
      const d = clean(col, await readBody(req));
      if (!d) return send(res, 400, { error: 'Неверные данные' });
      await store.put(col, id, d);
      return send(res, 200, { id, ...d });
    }
    if (req.method === 'DELETE' && id) {
      if (col === 'settings') return send(res, 405, { error: 'method not allowed' });
      if (col === 'accounts' && id.startsWith('mono_') && mono.configured()) return send(res, 409, { error: 'Карта Monobank подключена через MONO_TOKENS' });
      if (col === 'accounts' || col === 'categories') {
        const all = await store.all();
        const used = all.tx.some(t => t.accountId === id || t.toAccountId === id || t.categoryId === id);
        if (used) return send(res, 409, { error: 'Есть операции' });
      }
      await store.del(col, id);
      return send(res, 200, { ok: true });
    }
    send(res, 405, { error: 'method not allowed' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'Ошибка сервера' });
  }
});

store.init().then(() => server.listen(PORT, () => { console.log('Семейный бюджет запущен на порту ' + PORT); mono.start(); }))
  .catch(e => { console.error('Не удалось подключиться к базе:', e); process.exit(1); });
