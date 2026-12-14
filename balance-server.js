'use strict';
/**
 * PepeUpz — отдельный сервер баланса (Stars внутри приложения).
 *
 * Баланс каждого игрока хранится здесь, а не в localStorage браузера и не в server.js.
 * Мини-апп присылает ИЗМЕНЕНИЯ баланса (дельты) с уникальным opId:
 *   - операция применяется атомарно;
 *   - баланс не может уйти в минус (ответ 409 и актуальный баланс — клиент откатывается);
 *   - одна и та же операция (повтор запроса после обрыва сети) применяется только один раз.
 *
 * Суммы хранятся в копейках-«сотых» (целые числа), поэтому дробные ставки (например 0.25 ★)
 * не теряются при округлении.
 *
 * Запуск (отдельным сервисом, на своём домене):  node balance-server.js
 * Переменные окружения:
 *   BOT_TOKEN                 — токен бота (нужен для проверки подписи Telegram initData)
 *   DEV_MODE                  — true только для локальной проверки без Telegram
 *   BALANCE_PORT              — порт (по умолчанию 3100)
 *   BALANCE_DATA_FILE         — файл хранения (по умолчанию data/balance.json)
 *   BALANCE_ALLOWED_ORIGINS   — адреса мини-аппа через запятую, которым разрешён доступ (CORS)
 *   MAIN_SITE_URL             — адрес основного сайта; если задан, баланс выдаётся только игрокам,
 *                               которые приняли соглашение (проверка через /api/consent основного сервера)
 */
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ---------- .env (без внешних зависимостей, как в server.js) ----------
try {
  const envFile = path.join(__dirname, '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
} catch (e) { console.warn('Не удалось прочитать .env:', e.message); }

const PORT = Number(process.env.BALANCE_PORT) || 3100;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const DEV_MODE = String(process.env.DEV_MODE || '').toLowerCase() === 'true';
const DATA_FILE = process.env.BALANCE_DATA_FILE || path.join(__dirname, 'data', 'balance.json');
const MAIN_SITE_URL = String(process.env.MAIN_SITE_URL || '').replace(/\/$/, '');
const ALLOWED_ORIGINS = String(process.env.BALANCE_ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);

// Лимиты в копейках (1 ★ = 100)
const MAX_BALANCE = 1e12;       // 10 млрд ★
const MAX_DELTA = 1e11;         // 1 млрд ★ за одну операцию

if (!BOT_TOKEN && !DEV_MODE) {
  console.error('❌ Задайте BOT_TOKEN (или DEV_MODE=true для локальной проверки без Telegram).');
  process.exit(1);
}

// ---------- Хранилище ----------
fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
let db = { accounts: {} };
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (_) { /* первый запуск */ }
db.accounts = db.accounts || {};

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, DATA_FILE);
    } catch (e) { console.error('Ошибка сохранения баланса:', e); }
  }, 50);
}
process.on('SIGTERM', () => {
  try { fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); } catch (_) {}
  process.exit(0);
});

// ---------- Авторизация (та же схема, что в server.js) ----------
function verifyInitData(initData) {
  if (!BOT_TOKEN || !initData) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const dcs = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const calc = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
    const a = Buffer.from(calc, 'hex'), b = Buffer.from(hash, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const age = Date.now() / 1000 - Number(params.get('auth_date') || 0);
    if (!(age >= 0 && age < 86400)) return null;
    const u = JSON.parse(params.get('user') || 'null');
    if (!u || !Number.isInteger(u.id)) return null;
    return { id: u.id };
  } catch (_) { return null; }
}

function authUser(req) {
  const initData = req.get('x-init-data');
  if (initData) {
    const u = verifyInitData(initData);
    if (u) return u;
  }
  if (DEV_MODE) {
    try {
      const u = JSON.parse(req.get('x-dev-user') || 'null');
      if (u && Number.isInteger(u.id)) return { id: u.id };
    } catch (_) { /* ignore */ }
  }
  return null;
}

// Проверка соглашения на основном сервере (кэш на 5 минут)
const consentCache = new Map();
async function hasConsent(req, userId) {
  if (DEV_MODE || !MAIN_SITE_URL) return true;
  const hit = consentCache.get(userId);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.ok;
  try {
    const headers = {};
    if (req.get('x-init-data')) headers['X-Init-Data'] = req.get('x-init-data');
    const r = await fetch(MAIN_SITE_URL + '/api/consent', { headers });
    const j = r.ok ? await r.json() : { consent: false };
    const ok = !!j.consent;
    if (ok) consentCache.set(userId, { ok, at: Date.now() });
    return ok;
  } catch (_) {
    return false;
  }
}

// ---------- HTTP ----------
const app = express();
app.disable('x-powered-by');

app.use((req, res, next) => {
  const origin = String(req.get('origin') || '').replace(/\/$/, '');
  if (ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Headers', 'content-type, x-init-data, x-dev-user');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '4kb' }));
app.use((err, _req, res, _next) => res.status(400).json({ error: 'bad_request' }));

// простой лимит запросов на пользователя
const hits = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) { hits.set(key, arr); return true; }
  arr.push(now); hits.set(key, arr);
  return false;
}

async function needUser(req, res, next) {
  const u = authUser(req);
  if (!u) return res.status(401).json({ error: 'unauthorized' });
  if (rateLimited('bal:' + u.id, 120, 60 * 1000)) return res.status(429).json({ error: 'too_many_requests' });
  if (!(await hasConsent(req, u.id))) return res.status(403).json({ error: 'consent_required' });
  req.userId = String(u.id);
  next();
}

const toCents = v => Math.round(Number(v) * 100);
const stars = cents => Math.round(cents) / 100;

// Текущий баланс
app.get('/api/balance', needUser, (req, res) => {
  const rec = db.accounts[req.userId];
  if (!rec) return res.json({ exists: false, balance: null });
  res.json({ exists: true, balance: stars(rec.balance) });
});

// Первое создание счёта (миграция: берём баланс, который был у игрока в браузере)
app.post('/api/balance/init', needUser, (req, res) => {
  const existing = db.accounts[req.userId];
  if (existing) return res.json({ exists: true, balance: stars(existing.balance) });
  const start = toCents(req.body && req.body.balance);
  if (!Number.isFinite(start) || start < 0 || start > MAX_BALANCE) return res.status(400).json({ error: 'bad_balance' });
  db.accounts[req.userId] = { balance: start, ops: [], log: [], updatedAt: Date.now() };
  save();
  res.json({ exists: true, balance: stars(start) });
});

// Изменение баланса: { opId, delta } — delta в ★ (может быть отрицательной)
app.post('/api/balance/op', needUser, (req, res) => {
  const rec = db.accounts[req.userId];
  if (!rec) return res.status(404).json({ error: 'not_initialized' });

  const b = req.body || {};
  const opId = String(b.opId || '');
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(opId)) return res.status(400).json({ error: 'bad_op_id' });
  const delta = toCents(b.delta);
  if (!Number.isFinite(delta) || delta === 0 || Math.abs(delta) > MAX_DELTA) return res.status(400).json({ error: 'bad_delta' });

  // повтор уже применённой операции (например, после обрыва сети) — ничего не меняем
  if (rec.ops.includes(opId)) return res.json({ ok: true, duplicate: true, balance: stars(rec.balance) });

  const next = rec.balance + delta;
  if (next < 0) return res.status(409).json({ error: 'insufficient', balance: stars(rec.balance) });
  if (next > MAX_BALANCE) return res.status(400).json({ error: 'balance_limit' });

  rec.balance = next;
  rec.ops.push(opId);
  if (rec.ops.length > 300) rec.ops.splice(0, rec.ops.length - 300);
  rec.log.push({ at: Date.now(), delta: stars(delta), opId });
  if (rec.log.length > 50) rec.log.splice(0, rec.log.length - 50);
  rec.updatedAt = Date.now();
  save();
  res.json({ ok: true, balance: stars(next) });
});

app.get('/healthz', (_req, res) => res.send('ok'));
app.use((_req, res) => res.status(404).json({ error: 'not_found' }));

app.listen(PORT, () => {
  console.log(`✅ Сервер баланса: http://localhost:${PORT}`);
  if (DEV_MODE) console.log('🧪 DEV_MODE включён — проверка Telegram отключена.');
  if (!MAIN_SITE_URL && !DEV_MODE) console.log('ℹ️  MAIN_SITE_URL не задан — проверка соглашения отключена.');
});
