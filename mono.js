// Подключение карт Monobank через личный API (https://api.monobank.ua/).
// Токены задаются переменной окружения MONO_TOKENS:  "Ihor:uXXXX,Олена:uYYYY"  (имя — подпись в колонке «Кто»).
const crypto = require('crypto');

const API = process.env.MONO_API || 'https://api.monobank.ua';
const GAP = +process.env.MONO_GAP_MS || 61000; // лимит Monobank: 1 запрос в 60 секунд
const CUR = { 980: 'UAH', 978: 'EUR', 840: 'USD', 985: 'PLN' };

// MCC → категория расходов (по названию стандартных категорий бюджета)
const MCC = [
  ['Продукты', [5411, 5412, 5422, 5441, 5451, 5462, 5499, 5297, 5298]],
  ['Кафе и рестораны', [5811, 5812, 5813, 5814]],
  ['Транспорт и авто', [4111, 4112, 4121, 4131, 4411, 4457, 4468, 4511, 4582, 4784, 4789, 5013, 5172, 5511, 5521, 5531, 5532, 5533, 5541, 5542, 5552, 5571, 5592, 5598, 5599, 7511, 7512, 7513, 7519, 7523, 7531, 7534, 7535, 7538, 7542, 7549, [3000, 3299], [3351, 3441]]],
  ['Коммунальные услуги', [4900]],
  ['Связь и интернет', [4812, 4814, 4815, 4816, 4821, 4899]],
  ['Здоровье и аптека', [5122, 5292, 5295, 5912, 5975, 5976, 8011, 8021, 8031, 8041, 8042, 8043, 8049, 8050, 8062, 8071, 8099]],
  ['Дети', [5641, 5945, 8211, 8220, 8241, 8244, 8249, 8299, 8351]],
  ['Одежда и обувь', [5131, 5137, 5139, 5611, 5621, 5631, 5651, 5655, 5661, 5681, 5691, 5697, 5698, 5699, 5931, 5948]],
  ['Дом и быт', [780, 1520, 1711, 1731, 1740, 1750, 1761, 1771, 2842, 5021, 5039, 5046, 5051, 5065, 5072, 5074, 5085, 5198, 5200, 5211, 5231, 5251, 5261, 5271, 5712, 5713, 5714, 5718, 5719, 5722, 5732, 5733, 5734, 5735, 5932, 5937, 5950, 5996, 7210, 7211, 7216, 7217, 7623, 7629, 7631, 7641, 7692, 7699]],
  ['Развлечения', [4722, 5815, 5816, 5817, 5818, 5940, 5941, 5942, 5970, 5971, 5972, 5994, 7011, 7032, 7033, 7829, 7832, 7841, 7911, 7922, 7929, 7932, 7933, 7941, 7991, 7992, 7993, 7994, 7996, 7997, 7998, 7999, [3501, 3999]]],
  ['Подарки', [5193, 5947, 5992]],
];
function mccCategoryName(mcc) {
  for (const [name, list] of MCC) for (const x of list) if (Array.isArray(x) ? mcc >= x[0] && mcc <= x[1] : mcc === x) return name;
  return 'Прочие расходы';
}
function incomeCategoryName(desc) {
  if (/кешб|кэшб|cashback|відсотк|процент/i.test(desc)) return 'Кэшбэк и проценты';
  if (/зарплат|заробітн|salary/i.test(desc)) return 'Зарплата';
  return 'Прочие доходы';
}
const kyivDate = sec => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(sec * 1000));
const wait = ms => new Promise(r => setTimeout(r, ms));

module.exports = function createMono({ store, password }) {
  const tokens = String(process.env.MONO_TOKENS || process.env.MONO_TOKEN || '')
    .split(',').map(s => s.trim()).filter(Boolean)
    .map(s => { const i = s.indexOf(':'); return i > 0 && i < 30 ? { label: s.slice(0, i).trim(), token: s.slice(i + 1).trim() } : { label: '', token: s }; });
  const publicUrl = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
  const hookPath = '/mono/hook/' + crypto.createHash('sha256').update('mono:' + password).digest('hex').slice(0, 32);
  const hookUrl = publicUrl ? publicUrl + hookPath : '';
  const status = { configured: tokens.length, webhook: !!hookUrl, running: false, lastSync: null, lastEvent: null, log: [], accounts: [] };
  const say = m => { status.log.unshift(new Date().toISOString().slice(11, 19) + ' ' + m); status.log.length = Math.min(status.log.length, 15); console.log('[mono]', m); };

  async function call(token, path, opt = {}) {
    const r = await fetch(API + path, { ...opt, headers: { 'X-Token': token, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000) });
    const txt = await r.text();
    if (!r.ok) throw new Error('Monobank ответил ' + r.status + (txt ? ': ' + txt.slice(0, 120) : ''));
    return txt ? JSON.parse(txt) : {};
  }

  async function ensureAccount(a, label) {
    const cur = CUR[a.currencyCode];
    if (!cur) return null;
    const id = 'mono_' + a.id;
    const ex = await store.get('accounts', id);
    if (!ex) {
      const pan = ((a.maskedPan && a.maskedPan[0]) || '').slice(-4);
      await store.put('accounts', id, {
        name: ('Monobank ' + (label ? label + ' ' : '') + (pan ? '•' + pan : a.type || '')).trim().slice(0, 40),
        type: 'card', currency: cur, initial: Math.round(a.balance) / 100, order: Date.now(),
        bank: 'mono', monoId: a.id, owner: label, connectedAt: Math.floor(Date.now() / 1000),
      });
      say('Подключена карта ' + (pan ? '•' + pan : a.id) + ' (' + cur + ')');
    }
    return id;
  }

  async function importItem(monoAccountId, it, ctx) {
    const accId = 'mono_' + monoAccountId;
    const acc = await store.get('accounts', accId);
    if (!acc || !it || !it.id) return false;
    const id = 'mono_' + it.id;
    if (await store.get('tx', id)) return false;
    const amt = Math.round(it.amount) / 100;
    if (!amt) return false;
    const type = amt < 0 ? 'expense' : 'income';
    const c = ctx || await context();
    const ruleId = type === 'expense' && c.rules[String(it.mcc)];
    let cat = ruleId && c.cats.find(x => x.id === ruleId && x.kind === type);
    if (!cat) {
      const name = type === 'expense' ? mccCategoryName(+it.mcc || 0) : incomeCategoryName(String(it.description || ''));
      cat = c.cats.find(x => x.kind === type && x.name === name) || c.cats.find(x => x.kind === type && /^Прочие/.test(x.name));
    }
    await store.put('tx', id, {
      type, amount: Math.abs(amt), date: kyivDate(it.time), accountId: accId, toAccountId: '', categoryId: cat ? cat.id : '',
      note: String(it.description || '').slice(0, 120), by: acc.owner || 'Monobank', via: 'mono', createdAt: it.time * 1000,
      toAmount: 0, currency: acc.currency, mcc: +it.mcc || 0,
    });
    // операции до момента подключения уже учтены в стартовом остатке карты
    if (acc.connectedAt && it.time < acc.connectedAt) {
      acc.initial = Math.round((acc.initial - amt) * 100) / 100;
      await store.put('accounts', accId, acc);
    }
    return true;
  }

  async function context() {
    const all = await store.all();
    const m = (all.settings || []).find(s => s.id === 'mcc');
    return { cats: all.categories, rules: (m && m.rules) || {} };
  }

  async function connect(t) {
    const info = await call(t.token, '/personal/client-info');
    const label = t.label || (info.name || '').split(' ')[0] || '';
    const accs = [];
    for (const a of info.accounts || []) { const id = await ensureAccount(a, label); if (id) accs.push({ monoId: a.id, id, label }); }
    if (hookUrl && info.webHookUrl !== hookUrl) {
      await wait(GAP);
      await call(t.token, '/personal/webhook', { method: 'POST', body: JSON.stringify({ webHookUrl: hookUrl }) });
      say('Вебхук установлен для ' + (label || 'токена'));
    }
    return accs;
  }

  async function sync(days) {
    if (status.running || !tokens.length) return;
    status.running = true;
    let added = 0;
    try {
      const all = [];
      for (const t of tokens) {
        try { all.push(...await connect(t).then(list => list.map(x => ({ ...x, token: t.token })))); }
        catch (e) { say('Ошибка подключения ' + (t.label || 'токена') + ': ' + e.message); }
      }
      status.accounts = all.map(({ token, ...x }) => x);
      const to = Math.floor(Date.now() / 1000), from = to - Math.min(days, 31) * 86400;
      for (const a of all) {
        await wait(GAP);
        try {
          const items = await call(a.token, `/personal/statement/${a.monoId}/${from}/${to}`);
          const ctx = await context();
          for (const it of (Array.isArray(items) ? items : []).sort((x, y) => x.time - y.time)) if (await importItem(a.monoId, it, ctx)) added++;
          say('Выписка загружена: ' + a.id.replace('mono_', '').slice(0, 6) + '…');
        } catch (e) { say('Ошибка выписки: ' + e.message); }
      }
      status.lastSync = Date.now();
      say('Синхронизация завершена, новых операций: ' + added);
    } finally { status.running = false; }
  }

  async function handleWebhook(body) {
    if (!body || body.type !== 'StatementItem' || !body.data) return;
    status.lastEvent = Date.now();
    try { if (await importItem(body.data.account, body.data.statementItem)) say('Новая операция с карты'); }
    catch (e) { say('Ошибка вебхука: ' + e.message); }
  }

  async function learn(tx, categoryId) {
    if (tx.via !== 'mono' || !tx.mcc || tx.type !== 'expense') return;
    const m = (await store.get('settings', 'mcc')) || { rules: {} };
    m.rules = m.rules || {};
    m.rules[String(tx.mcc)] = categoryId;
    await store.put('settings', 'mcc', m);
  }

  function start() {
    if (!tokens.length) return;
    if (!hookUrl) say('Не задан адрес сайта (PUBLIC_URL) — мгновенные уведомления не работают, только синхронизация');
    // при каждом запуске (в т.ч. после «сна» на Render) догружаем последние 3 дня
    setTimeout(() => sync(3).catch(e => say('Ошибка: ' + e.message)), 2000);
  }

  return { mccName: mccCategoryName, hookPath, status, sync, handleWebhook, learn, start, configured: () => tokens.length > 0, etaSec: () => Math.round(GAP / 1000) * (tokens.length * 3 + 1) };
};
