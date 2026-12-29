const test = require('node:test');
const assert = require('node:assert/strict');
const { withServer } = require('./helpers');

const WITHDRAW = 'https://pay.moneyfusion.net/api/v1/withdraw';
const payout = (over = {}) => ({
  id: 'versement-1', status: 'pending', amount: 800, recipient_phone: '0700000001', withdraw_mode: 'wave-ci',
  scheduled_for: '2026-01-01T00:00:00Z', type: 'seller', user_id: 'vendeur', provider_token: null, ...over,
});
const users = { client: { id: 'u-client' }, admin: { id: 'u-admin' } };
const setup = (p, answer) => ({
  tables: { payouts: [p], users: [{ id: 'u-client', role: 'user' }, { id: 'u-admin', role: 'admin' }] },
  users, routes: ['payouts', 'payout-webhook', 'engagement'], answers: { [WITHDRAW]: answer },
});
const as = (who) => ({ headers: { Authorization: `Bearer ${who}` } });
const run = (call, who = 'client', query = '') => call('POST', `/process-payouts${query}`, as(who));

test('un virement accepté garde son numéro de suivi', async () => {
  await withServer(setup(payout(), { statut: true, tokenPay: 'tp-1' }), async ({ call, db }) => {
    await run(call);
    assert.equal(db.tables.payouts[0].status, 'processing');
    assert.equal(db.tables.payouts[0].provider_token, 'tp-1');
  });
});

for (const [name, answer] of [
  ['connexion coupée', () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); }],
  ['délai dépassé', () => { throw new DOMException('trop long', 'TimeoutError'); }],
  ['erreur 502', () => new Response('<html>Bad gateway</html>', { status: 502 })],
]) {
  test(`${name} : le virement n'est jamais renvoyé tout seul`, async () => {
    let sent = 0;
    await withServer(setup(payout(), () => { sent += 1; return answer(); }), async ({ call, db }) => {
      await run(call);
      await run(call, 'admin', '?force=true&retry_failed=true');
      assert.equal(sent, 1);
      assert.equal(db.tables.payouts[0].status, 'processing');
      assert.match(db.tables.payouts[0].failure_reason, /vérifier auprès de MoneyFusion/);
    });
  });
}

test('une demande jamais partie, ou un solde insuffisant, reste relançable', async () => {
  const notSent = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); };
  const noFunds = { statut: true, message: 'Le montant demandé est supérieur à votre solde.' };
  for (const answer of [notSent, noFunds]) {
    await withServer(setup(payout(), answer), async ({ call, db }) => {
      await run(call);
      assert.equal(db.tables.payouts[0].status, 'failed');
    });
  }
});

test('un client ne choisit pas la passerelle et ne voit pas les virements des autres', async () => {
  await withServer(setup(payout(), { statut: true, tokenPay: 'tp-2' }), async ({ call, db }) => {
    const res = await run(call, 'client', '?provider=saspay&force=true');
    assert.equal(res.body.success, true);
    assert.equal(res.body.results, undefined);
    assert.equal(db.tables.payouts[0].provider_token, 'tp-2');
  });
  await withServer(setup(payout(), { statut: true, tokenPay: 'tp-3' }), async ({ call }) => {
    assert.equal((await run(call, 'admin')).body.results.length, 1);
  });
});

test('la notification de virement est protégée et sans effet une fois le versement payé', async () => {
  await withServer(setup(payout({ status: 'processing', provider_token: 'tp-4' }), {}), async ({ call, db }) => {
    const send = (event, secret) => call('POST', '/payout-webhook', { body: { event, tokenPay: 'tp-4' }, headers: { 'x-payout-webhook-secret': secret } });
    assert.equal((await send('payout.session.completed', 'faux')).status, 403);
    await send('payout.session.completed', 'secret-payout');
    assert.equal(db.tables.payouts[0].status, 'paid');
    await send('payout.session.cancelled', 'secret-payout');
    assert.equal(db.tables.payouts[0].status, 'paid');
  });
});

test('un versement déjà payé ne peut pas être marqué payé une deuxième fois', async () => {
  await withServer(setup(payout({ status: 'paid' }), {}), async ({ call }) => {
    assert.equal((await call('POST', '/mark-payout-manual/versement-1', { ...as('admin'), body: {} })).status, 409);
    assert.equal((await call('POST', '/mark-payout-manual/versement-1', { ...as('client'), body: {} })).status, 403);
  });
});

test('un simple compte ne peut pas lancer les relances envoyées à tous', async () => {
  await withServer(setup(payout(), {}), async ({ call }) => {
    assert.equal((await call('GET', '/jobs/engagement-nudges', as('client'))).status, 403);
    assert.equal((await call('GET', '/jobs/engagement-nudges')).status, 401);
  });
});
