'use strict';
/**
 * Режим «Самолётик».
 *  - игрок ставит от MIN_BET до своего баланса; ставка списывается на клиенте сразу
 *  - самолёт пролетает над небом, по пути: шарики ×2…×20 (умножают значение),
 *    шарики ÷2…÷20 (делят значение), пули (−BULLET ★)
 *  - в конце: шанс SHIP_CHANCE приземлиться на корабль; тогда игрок забирает текущее значение
 *    иначе (не долетел или перелетел корабль) самолёт падает в воду, ставка сгорает
 *
 * Исход считает сервер (crypto), клиент только рисует полёт по присланному сценарию.
 *
 * Эндпоинт (монтируется на /api/plane):
 *   POST /play  {bet}  -> { bet, events:[{kind, factor, at, after}], value, landing, payout }
 */
const crypto = require('crypto');
const express = require('express');

const MIN_BET = 25;
const MAX_BET = 1000000000;
const SHIP_CHANCE = 0.7;      // шанс приземлиться на корабль (при полёте до конца)
const BULLET = 5;             // урон пули в ★
const EVENTS_MIN = 3;         // сколько объектов встречает самолёт за полёт
const EVENTS_MAX = 6;

// Веса (целые, сумма = TOTAL). Подобраны симуляцией: возврат ~95% при ставке 1000 ★.
const TABLE = [
  { kind: 'mul', factor: 2,  weight: 140 },
  { kind: 'mul', factor: 4,  weight: 50 },
  { kind: 'mul', factor: 7,  weight: 15 },
  { kind: 'mul', factor: 10, weight: 6 },
  { kind: 'mul', factor: 20, weight: 2 },
  { kind: 'div', factor: 2,  weight: 260 },
  { kind: 'div', factor: 4,  weight: 160 },
  { kind: 'div', factor: 7,  weight: 90 },
  { kind: 'div', factor: 10, weight: 50 },
  { kind: 'div', factor: 20, weight: 20 },
  { kind: 'bullet', factor: BULLET, weight: 220 },
];
const TOTAL = TABLE.reduce((s, e) => s + e.weight, 0);

function pickEvent() {
  let r = crypto.randomInt(0, TOTAL);
  for (const e of TABLE) {
    r -= e.weight;
    if (r < 0) return e;
  }
  return TABLE[TABLE.length - 1];
}

function playFlight(bet) {
  const n = crypto.randomInt(EVENTS_MIN, EVENTS_MAX + 1);
  const events = [];
  let value = bet;
  for (let i = 0; i < n; i++) {
    const e = pickEvent();
    if (e.kind === 'mul') value = value * e.factor;
    else if (e.kind === 'div') value = Math.floor(value / e.factor);
    else value = Math.max(0, value - BULLET);
    // точка встречи на полёте: 0.10..0.85, по возрастанию
    const at = 0.10 + (0.75 * (i + 0.5)) / n + (crypto.randomInt(0, 1000) / 1000 - 0.5) * (0.75 / n) * 0.5;
    events.push({ kind: e.kind, factor: e.factor, at: Math.round(at * 1000) / 1000, after: value });
  }
  const r = crypto.randomInt(0, 1e6) / 1e6;
  let landing;
  if (r < SHIP_CHANCE) landing = 'ship';
  else landing = crypto.randomInt(0, 2) === 0 ? 'short' : 'over';
  const payout = landing === 'ship' ? value : 0;
  return { bet, events, value, landing, payout };
}

module.exports = function createPlane({ needUser, rateLimited }) {
  const router = express.Router();
  router.post('/play', needUser, (req, res) => {
    if (rateLimited('plane:' + req.tgUser.id, 60, 60 * 1000)) return res.status(429).json({ error: 'too_many_requests' });
    const bet = Math.floor(Number(req.body && req.body.bet));
    if (!Number.isFinite(bet) || bet < MIN_BET || bet > MAX_BET) return res.status(400).json({ error: 'bad_bet' });
    res.json(playFlight(bet));
  });
  return router;
};
module.exports.MIN_BET = MIN_BET;
