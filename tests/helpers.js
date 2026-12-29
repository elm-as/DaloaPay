/**
 * Monte les vraies routes sur une fausse base et de faux prestataires.
 * Aucun appel ne sort de la machine : toute adresse inconnue fait échouer le test.
 */
process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
process.env.ADMIN_SECRET = 'secret-admin';
process.env.PAYOUT_WEBHOOK_SECRET = 'secret-payout';
process.env.SASPAY_WEBHOOK_SECRET = 'secret-saspay';
process.env.SASPAY_API_URL = 'https://saspay.test/api';
process.env.SASPAY_API_KEY = 'test';
process.env.MONEYFUSION_PRIVATE_KEY = 'test';
process.env.FUSION_API_URL = 'https://fusion.test/pay';
process.env.PAYMENT_PROVIDER = 'moneyfusion';
process.env.VAPID_PUBLIC_KEY = '';
process.env.VAPID_PRIVATE_KEY = '';
process.env.NODE_ENV = 'test';

const env = require('../config/env');
const { createFakeSupabase } = require('./fake-supabase');

let current = null;
env.getSupabaseAdminClient = () => current;
const push = require('../services/push');
push.sendPushToUser = async () => ({ sent: 0 });

// Les plafonds par minute gêneraient des tests lancés à la suite.
const limiters = require('../config/rate-limiters');
for (const name of Object.keys(limiters)) limiters[name] = (_req, _res, next) => next();

const express = require('express');
const realFetch = globalThis.fetch;
let providers = {};

globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
  for (const [prefix, answer] of Object.entries(providers)) {
    if (url.startsWith(prefix)) {
      const value = typeof answer === 'function' ? await answer(url, init) : answer;
      if (value instanceof Response) return value;
      return new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  }
  throw new Error(`Appel réseau non prévu dans un test : ${url}`);
};

async function withServer({ tables, users, answers = {}, routes }, run) {
  current = createFakeSupabase(tables, { users });
  providers = answers;
  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); } }));
  for (const name of routes) app.use('/', require(`../routes/${name}`));
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { body, headers } = {}) => {
    const res = await realFetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  try {
    return await run({ call, db: current.db });
  } finally {
    await new Promise((ok) => server.close(ok));
  }
}

module.exports = { withServer };
