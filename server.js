// Семейный бюджет — сервер для Render (Node.js + PostgreSQL).
// Без DATABASE_URL данные хранятся в файле data.json (для локального запуска).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.FAMILY_PASSWORD || '';
const COLS = ['accounts', 'categories', 'tx'];
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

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
      const { rows } = await pool.query('SELECT count(*)::int AS n FROM docs');
      if (rows[0].n === 0) for (const col of Object.keys(DEFAULTS)) for (const [id, d] of DEFAULTS[col]) await this.put(col, id, d);
    },
    async all() {
      const { rows } = await pool.query('SELECT col, id, data FROM docs');
      const out = { accounts: [], categories: [], tx: [] };
      for (const r of rows) if (out[r.col]) out[r.col].push({ id: r.id, ...r.data });
      return out;
    },
    async put(col, id, data) {
      await pool.query(`INSERT INTO docs (col, id, data) VALUES ($1,$2,$3)
        ON CONFLICT (col, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, [col, id, data]);
    },
    async del(col, id) { await pool.query('DELETE FROM docs WHERE col=$1 AND id=$2', [col, id]); },
  };
} else {
  const FILE = path.join(__dirname, 'data.json');
  let data = { accounts: {}, categories: {}, tx: {} };
  const flush = () => fs.writeFileSync(FILE, JSON.stringify(data));
  store = {
    async init() {
      if (fs.existsSync(FILE)) data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      else { for (const col of Object.keys(DEFAULTS)) for (const [id, d] of DEFAULTS[col]) data[col][id] = d; flush(); }
    },
    async all() {
      const out = {};
      for (const c of COLS) out[c] = Object.entries(data[c] || {}).map(([id, d]) => ({ id, ...d }));
      return out;
    },
    async put(col, id, d) { data[col][id] = d; flush(); },
    async del(col, id) { delete data[col][id]; flush(); },
  };
}

// ---------- проверка данных ----------
const str = (v, max) => String(v ?? '').slice(0, max);
const num = v => (Number.isFinite(+v) ? Math.round(+v * 100) / 100 : 0);
function clean(col, b) {
  if (col === 'accounts') return { name: str(b.name, 40) || 'Счёт', type: b.type === 'cash' ? 'cash' : 'card', initial: num(b.initial), order: num(b.order) || Date.now() };
  if (col === 'categories') return { name: str(b.name, 40) || 'Категория', kind: b.kind === 'income' ? 'income' : 'expense', order: num(b.order) || Date.now() };
  const type = ['income', 'expense', 'transfer'].includes(b.type) ? b.type : null;
  const amount = Math.abs(num(b.amount));
  const date = /^\d{4}-\d\d-\d\d$/.test(b.date) ? b.date : null;
  if (!type || !amount || !date || !b.accountId) return null;
  return {
    type, amount, date, accountId: str(b.accountId, 64), toAccountId: str(b.toAccountId, 64), categoryId: str(b.categoryId, 64),
    note: str(b.note, 120), by: str(b.by, 40), via: str(b.via, 10), createdAt: num(b.createdAt) || Date.now(),
  };
}

// ---------- HTTP ----------
const okKey = k => PASSWORD && k && k.length === PASSWORD.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(PASSWORD));
function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 1e5) { reject(new Error('too big')); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return send(res, 200, INDEX, 'text/html; charset=utf-8');
    if (p === '/healthz') return send(res, 200, { ok: true });
    if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    if (!PASSWORD) return send(res, 500, { error: 'FAMILY_PASSWORD не задан на сервере' });
    if (!okKey(req.headers['x-family-key'] || '')) return send(res, 401, { error: 'Неверный пароль' });

    const [, , col, id] = p.split('/');
    if (req.method === 'GET' && col === 'state') return send(res, 200, await store.all());
    if (!COLS.includes(col)) return send(res, 404, { error: 'not found' });
    if (req.method === 'POST' && !id) {
      const d = clean(col, await readBody(req));
      if (!d) return send(res, 400, { error: 'Неверные данные' });
      const newId = crypto.randomUUID();
      await store.put(col, newId, d);
      return send(res, 201, { id: newId, ...d });
    }
    if (req.method === 'DELETE' && id) {
      if (col !== 'tx') {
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

store.init().then(() => server.listen(PORT, () => console.log('Семейный бюджет запущен на порту ' + PORT)))
  .catch(e => { console.error('Не удалось подключиться к базе:', e); process.exit(1); });
