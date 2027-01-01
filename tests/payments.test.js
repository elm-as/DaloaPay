const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { withServer } = require('./helpers');

const ESCROW = '11111111-1111-4111-8111-111111111111';
const SESSION = '22222222-2222-4222-8222-222222222222';
const OTHER_PAYMENT = '33333333-3333-4333-8333-333333333333';

const item = (seller, amount = 5000) => ({
  listing_id: `annonce-${seller}`, seller_id: seller, unit_price: amount, quantity: 1,
  product_amount: amount, delivery_fee: 500, platform_fee: 100, seller_amount: amount - 175,
});
const escrow = (over = {}) => ({
  id: ESCROW, buyer_id: 'acheteur', seller_id: 'v1', order_id: null, status: 'pending', total_amount: 5600,
  payment_reference: 'token-fusion', payment_method: 'mobile_money',
  order_metadata: { items: [item('v1')], delivery_address: 'Tazibouo', delivery_mode: 'delivery' }, ...over,
});
const fusion = (statut, montant = 5432, frais = 168) => ({ statut: true, data: { statut, Montant: montant, frais } });
const NOTIF = 'https://pay.moneyfusion.net/paiementNotif/';
const mfBody = { personal_Info: [{ transactionId: ESCROW, type: 'order' }] };
const setup = (e, answers) => ({ tables: { escrow_transactions: [e] }, routes: ['payment-webhook', 'payment-status'], answers });

test('MoneyFusion : un paiement confirmé crée une seule commande, même notifié trois fois', async () => {
  await withServer(setup(escrow(), { [NOTIF]: fusion('paid') }), async ({ call, db }) => {
    await Promise.all([1, 2, 3].map(() => call('POST', '/payment-webhook', { body: mfBody })));
    await call('GET', `/check-payment?transactionId=${ESCROW}`);
    assert.equal(db.tables.orders.length, 1);
    assert.equal(db.tables.escrow_transactions[0].status, 'funded');
    assert.equal(db.tables.escrow_transactions[0].order_id, db.tables.orders[0].id);
  });
});

test('MoneyFusion : un paiement insuffisant ne crée rien', async () => {
  await withServer(setup(escrow(), { [NOTIF]: fusion('paid', 100, 3) }), async ({ call, db }) => {
    const res = await call('POST', '/payment-webhook', { body: mfBody });
    assert.equal(res.body.status, 'underpaid');
    assert.equal(db.tables.orders, undefined);
  });
});

test('un client qui paie après un premier échec reçoit bien sa commande', async () => {
  let statut = 'no paid';
  await withServer(setup(escrow(), { [NOTIF]: () => fusion(statut) }), async ({ call, db }) => {
    await call('POST', '/payment-webhook', { body: mfBody });
    assert.equal(db.tables.escrow_transactions[0].status, 'cancelled');
    statut = 'paid';
    const res = await call('GET', `/check-payment?transactionId=${ESCROW}`);
    assert.equal(res.body.status, 'paid');
    assert.equal(db.tables.orders.length, 1);
    assert.equal(db.tables.escrow_transactions[0].status, 'funded');
  });
});

test('un paiement annulé et jamais réglé reste un échec', async () => {
  await withServer(setup(escrow({ status: 'cancelled' }), { [NOTIF]: fusion('pending', 0, 0) }), async ({ call, db }) => {
    const res = await call('GET', `/check-payment?transactionId=${ESCROW}`);
    assert.equal(res.body.status, 'failure');
    assert.equal(db.tables.orders, undefined);
  });
});

test('repas : un échec laisse le séquestre en attente, un paiement tardif sera remboursé', async () => {
  const food = escrow({ order_id: 'repas-1', order_metadata: { kind: 'food', order_id: 'repas-1' } });
  let statut = 'no paid';
  await withServer(setup(food, { [NOTIF]: () => fusion(statut) }), async ({ call, db }) => {
    const body = { personal_Info: [{ transactionId: ESCROW, type: 'food_order' }] };
    await call('POST', '/payment-webhook', { body });
    assert.equal(db.tables.escrow_transactions[0].status, 'pending');
    statut = 'paid';
    await call('POST', '/payment-webhook', { body });
    assert.deepEqual(db.rpcCalls.map((c) => c.name), ['food_confirm_payment']);
  });
});

const sasEscrow = () => escrow({ payment_reference: SESSION });
const session = (over) => ({ [`https://saspay.test/api/checkout-sessions/${SESSION}/`]: { id: SESSION, amount: '5600.00', status: 'PENDING', ...over } });
const forged = { event: 'transaction.success', data: { id: OTHER_PAYMENT, status: 'SUCCESS', amount: '5600.00', metadata: { transactionId: ESCROW } } };

test('SasPay : le reçu d’un autre paiement ne valide pas une commande', async () => {
  const answers = { ...session(), 'https://saspay.test/api/payments/': { id: OTHER_PAYMENT, status: 'SUCCESS', requested_amount: '200.00' } };
  await withServer(setup(sasEscrow(), answers), async ({ call, db }) => {
    for (const path of ['/saspay-webhook', '/payment-webhook']) {
      const res = await call('POST', path, { body: forged });
      assert.equal(res.status, 403);
    }
    assert.equal(db.tables.orders, undefined);
    assert.equal(db.tables.escrow_transactions[0].status, 'pending');
  });
});

test('SasPay : sans secret configuré, une notification seule ne vaut pas paiement', async () => {
  const { ENV } = require('../config/env');
  const saved = ENV.SASPAY_WEBHOOK_SECRET;
  ENV.SASPAY_WEBHOOK_SECRET = '';
  try {
    await withServer(setup(sasEscrow(), session()), async ({ call, db }) => {
      assert.equal((await call('POST', '/saspay-webhook', { body: forged })).status, 403);
      assert.equal(db.tables.orders, undefined);
    });
  } finally { ENV.SASPAY_WEBHOOK_SECRET = saved; }
});

test('SasPay : notre session payée crée la commande', async () => {
  await withServer(setup(sasEscrow(), session({ status: 'PAID' })), async ({ call, db }) => {
    assert.equal((await call('POST', '/saspay-webhook', { body: forged })).body.status, 'paid');
    assert.equal(db.tables.orders.length, 1);
  });
});

test('SasPay : une notification signée est acceptée, sauf si le montant manque', async () => {
  const sign = (body) => crypto.createHmac('sha256', 'secret-saspay').update(JSON.stringify(body)).digest('hex');
  const noAmount = { ...forged, data: { ...forged.data, amount: undefined } };
  await withServer(setup(sasEscrow(), session()), async ({ call, db }) => {
    const low = await call('POST', '/saspay-webhook', { body: noAmount, headers: { 'x-webhook-signature': sign(noAmount) } });
    assert.equal(low.body.status, 'underpaid');
    const ok = await call('POST', '/saspay-webhook', { body: forged, headers: { 'x-webhook-signature': sign(forged) } });
    assert.equal(ok.body.status, 'paid');
    assert.equal(db.tables.orders.length, 1);
  });
});

test('une panne pendant un webhook répond 500 sans arrêter le serveur', async () => {
  await withServer(setup(sasEscrow(), session({ status: 'PAID' })), async ({ call, db }) => {
    db.failures.push({ table: 'orders', mode: 'insert' });
    assert.equal((await call('POST', '/saspay-webhook', { body: forged })).status, 500);
    assert.equal(db.tables.escrow_transactions[0].status, 'pending');
    db.failures.length = 0;
    assert.equal((await call('POST', '/saspay-webhook', { body: forged })).body.status, 'paid');
  });
});

test('plusieurs vendeurs : une commande et un séquestre chacun, sans doublon si la suite échoue', async () => {
  const two = escrow({ order_metadata: { items: [item('v1'), item('v2')], delivery_address: 'Lobia', delivery_mode: 'delivery' } });
  await withServer(setup(two, { [NOTIF]: fusion('paid', 10864, 336) }), async ({ call, db }) => {
    await call('POST', '/payment-webhook', { body: mfBody });
    assert.equal(db.tables.orders.length, 2);
    assert.deepEqual(db.tables.escrow_transactions.map((e) => e.seller_id), ['v1', 'v2']);
    assert.ok(db.tables.escrow_transactions.every((e) => e.order_id && e.status === 'funded'));
  });
  await withServer(setup(two, { [NOTIF]: fusion('paid', 10864, 336) }), async ({ call, db }) => {
    db.failures.push({ table: 'escrow_transactions', mode: 'update', when: (p) => 'order_id' in p });
    for (let i = 0; i < 4; i++) await call('POST', '/payment-webhook', { body: mfBody });
    assert.equal(db.tables.orders.length, 1, 'la même commande ne doit pas être recréée à chaque essai');
  });
});

test('commande enregistrée mais réponse perdue : on la reprend, sans doublon', async () => {
  await withServer(setup(escrow(), { [NOTIF]: fusion('paid') }), async ({ call, db }) => {
    db.failures.push({ table: 'orders', mode: 'insert', written: true });
    for (let i = 0; i < 3; i++) await call('GET', `/check-payment?transactionId=${ESCROW}`);
    assert.equal(db.tables.orders.length, 1, 'une seule commande malgré les nouvelles vérifications');
    db.failures.length = 0;
    const res = await call('GET', `/check-payment?transactionId=${ESCROW}`);
    assert.equal(res.body.status, 'paid');
    assert.equal(res.body.order_id, db.tables.orders[0].id);
    assert.equal(db.tables.orders.length, 1);
    assert.equal(db.tables.order_items.length, 1);
    assert.equal(db.tables.delivery_assignments.length, 1);
  });
});

test('le client ne peut pas remplacer nos identifiants dans un paiement SasPay', async () => {
  let sent;
  const answers = { 'https://saspay.test/api/checkout-sessions/': (_u, init) => { sent = JSON.parse(init.body); return { id: SESSION, checkout_url: 'https://saspay.test/p' }; } };
  await withServer({
    tables: { system_settings: [{ key: 'payment_settings', value: { provider: 'saspay' } }], users: [{ id: 'u1', email: 'a@b.ci' }] },
    users: { jeton: { id: 'u1' } }, routes: ['payments'], answers,
  }, async ({ call }) => {
    const res = await call('POST', '/create-payment', {
      headers: { Authorization: 'Bearer jeton' },
      body: { type: 'credits_pack_5', amount: 1, metadata: { transactionId: 'autre', type: 'order', userId: 'autre' } },
    });
    assert.equal(res.status, 200);
    assert.equal(sent.metadata.userId, 'u1');
    assert.equal(sent.metadata.type, 'credits_pack_5');
    assert.equal(sent.metadata.transactionId, res.body.transactionId);
    assert.equal(sent.amount, '500.00');
  });
});
