/**
 * Tests unitaires et d'intégration du bot WhatsApp DaloaMarket (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { ENV } = require('../../config/env');
const {
  normalizeWhatsappPhone,
  toLocalIvorianPhone,
  isValidIvorianPhone,
  buildPhoneLookupCandidates,
} = require('../phone-normalizer');
const { verifyMetaSignature, extractIncomingMessages } = require('../meta-client');
const { claimIncomingMessage } = require('../session-store');
const { handleIncomingWhatsappMessage } = require('../bot-engine');

function createMockSupabase(seed = {}) {
  const state = {
    users: [...(seed.users || [])],
    listings: [...(seed.listings || [])],
    sessions: new Map(),
    processed: new Set(),
    quotes: [],
    escrows: [],
    codCalls: [],
    storageUploads: [],
    districts: seed.districts || [{ name: 'Lobia', latitude: 6.88, longitude: -6.45 }],
  };

  function makeBuilder(table) {
    const ctx = { table, filters: [], op: 'select', payload: null, inCol: null, inVals: null };
    const exec = async () => {
      if (ctx.table === 'whatsapp_processed_messages' && ctx.op === 'insert') {
        if (state.processed.has(ctx.payload.wa_message_id)) {
          return { data: null, error: { code: '23505', message: 'duplicate key' } };
        }
        state.processed.add(ctx.payload.wa_message_id);
        return { data: ctx.payload, error: null };
      }
      if (ctx.table === 'whatsapp_sessions') {
        if (ctx.op === 'upsert') {
          state.sessions.set(ctx.payload.phone, { ...ctx.payload });
          return { data: ctx.payload, error: null };
        }
        const phone = ctx.filters.find((f) => f.col === 'phone')?.val;
        return { data: state.sessions.get(phone) || null, error: null };
      }
      if (ctx.table === 'users') {
        if (ctx.op === 'update') {
          const id = ctx.filters.find((f) => f.col === 'id')?.val;
          const idx = state.users.findIndex((u) => u.id === id);
          if (idx === -1) return { data: null, error: null };
          state.users[idx] = { ...state.users[idx], ...ctx.payload };
          return { data: state.users[idx], error: null };
        }
        if (ctx.inCol === 'phone') {
          const hit = state.users.find((u) => ctx.inVals.includes(u.phone) && !u.deleted_at) || null;
          return { data: hit, error: null };
        }
        const id = ctx.filters.find((f) => f.col === 'id')?.val;
        const found = state.users.find((u) => u.id === id) || null;
        return { data: found, error: null };
      }
      if (ctx.table === 'daloa_districts') {
        return { data: state.districts, error: null };
      }
      if (ctx.table === 'system_settings') {
        return { data: [{ key: 'payment_settings', value: { provider: 'moneyfusion' } }], error: null };
      }
      if (ctx.table === 'listings') {
        if (ctx.op === 'insert') {
          state.listings.push({ ...ctx.payload });
          return { data: ctx.payload, error: null };
        }
        const rows = state.listings.filter((l) => {
          const idEq = ctx.filters.find((f) => f.col === 'id' && f.type === 'eq')?.val;
          const idLike = ctx.filters.find((f) => f.col === 'id' && f.type === 'ilike')?.val;
          if (idEq && l.id !== idEq) return false;
          if (idLike && !l.id.startsWith(idLike.replace('%', ''))) return false;
          return l.status === 'active';
        });
        return { data: ctx.singleMode ? rows[0] || null : rows, error: null };
      }
      if (ctx.table === 'delivery_quotes') {
        if (ctx.op === 'insert') {
          const row = { id: '11111111-1111-1111-1111-111111111111', ...ctx.payload };
          state.quotes.push(row);
          return { data: row, error: null };
        }
        if (ctx.op === 'update') return { data: [{ id: '11111111-1111-1111-1111-111111111111' }], error: null };
      }
      if (ctx.table === 'escrow_transactions') {
        if (ctx.op === 'insert') {
          const row = { id: '22222222-2222-2222-2222-222222222222', ...ctx.payload };
          state.escrows.push(row);
          return { data: row, error: null };
        }
        return { data: null, error: null };
      }
      return { data: null, error: null };
    };

    const builder = {
      select: () => builder,
      insert: (payload) => { ctx.op = 'insert'; ctx.payload = payload; return builder; },
      update: (payload) => { ctx.op = 'update'; ctx.payload = payload; return builder; },
      upsert: (payload) => { ctx.op = 'upsert'; ctx.payload = payload; return builder; },
      eq: (col, val) => { ctx.filters.push({ col, val, type: 'eq' }); return builder; },
      ilike: (col, val) => { ctx.filters.push({ col, val, type: 'ilike' }); return builder; },
      gt: () => builder,
      is: () => builder,
      or: () => builder,
      order: () => builder,
      in: (col, vals) => { ctx.inCol = col; ctx.inVals = vals; return builder; },
      limit: () => builder,
      single: () => { ctx.singleMode = true; return exec(); },
      maybeSingle: () => { ctx.singleMode = true; return exec(); },
      then: (resolve, reject) => exec().then(resolve, reject),
    };
    return builder;
  }

  return {
    state,
    from: (table) => makeBuilder(table),
    auth: {
      admin: {
        createUser: async ({ email, user_metadata }) => {
          const id = '99999999-9999-9999-9999-999999999999';
          state.users.push({ id, email, ...user_metadata, banned: false, deleted_at: null });
          return { data: { user: { id } }, error: null };
        },
      },
    },
    storage: {
      from: (bucket) => ({
        upload: async (path) => { state.storageUploads.push({ bucket, path }); return { error: null }; },
        getPublicUrl: (path) => ({ data: { publicUrl: `https://cdn.test/${bucket}/${path}` } }),
      }),
    },
    rpc: async (name, args) => {
      if (name === 'whatsapp_create_cod_order') {
        state.codCalls.push(args);
        return {
          data: { success: true, order_id: '33333333-3333-3333-3333-333333333333', total_amount: 15500, delivery_fee: 500 },
          error: null,
        };
      }
      return { data: null, error: null };
    },
  };
}

test('phone-normalizer normalise et valide correctement les numéros CI', () => {
  assert.equal(normalizeWhatsappPhone('+225 07 01 02 03 04'), '2250701020304');
  assert.equal(toLocalIvorianPhone('2250501020304'), '0501020304');
  assert.equal(isValidIvorianPhone('0102030405'), true);
  assert.equal(isValidIvorianPhone('0902030405'), false);
  const candidates = buildPhoneLookupCandidates('2250701020304');
  assert.ok(candidates.includes('0701020304'));
  assert.ok(candidates.includes('+2250701020304'));
});

test('meta-client vérifie HMAC X-Hub-Signature-256 et extrait les messages', () => {
  const rawBody = JSON.stringify({
    entry: [{
      changes: [{
        value: {
          contacts: [{ profile: { name: 'Aya' } }],
          messages: [
            { id: 'wamid.1', from: '2250701020304', type: 'text', text: { body: '2' } },
            { id: 'wamid.2', from: '2250701020304', type: 'interactive', interactive: { button_reply: { id: 'OK', title: 'OK' } } },
            { id: 'wamid.3', from: '2250701020304', type: 'location', location: { latitude: 6.88, longitude: -6.45, name: 'Lobia' } },
          ],
        },
      }],
    }],
  });
  const sig = 'sha256=' + crypto.createHmac('sha256', 'my_secret').update(rawBody).digest('hex');
  assert.equal(verifyMetaSignature({ rawBody, signatureHeader: sig, appSecret: 'my_secret' }), true);
  assert.equal(verifyMetaSignature({ rawBody, signatureHeader: 'sha256=bad', appSecret: 'my_secret' }), false);

  const msgs = extractIncomingMessages(JSON.parse(rawBody));
  assert.equal(msgs.length, 3);
  assert.equal(msgs[0].text, '2');
  assert.equal(msgs[1].text, 'OK');
  assert.equal(msgs[2].location.latitude, 6.88);
});

test('session-store bloque les doublons webhook (23505)', async () => {
  const supabase = createMockSupabase();
  assert.equal(await claimIncomingMessage(supabase, { messageId: 'wamid.dup', phone: '2250701020304' }), true);
  assert.equal(await claimIncomingMessage(supabase, { messageId: 'wamid.dup', phone: '2250701020304' }), false);
});

test('parcours menu 3 (infos) et 4 (support wa.me)', async () => {
  const prevSupport = ENV.WHATSAPP_SUPPORT_PHONE;
  ENV.WHATSAPP_SUPPORT_PHONE = '2250799887766';
  try {
    const supabase = createMockSupabase();
    const resMenu = await handleIncomingWhatsappMessage({ supabase, message: { from: '2250701020304', text: 'Bonjour' } });
    assert.equal(resMenu.state, 'menu');
    assert.match(resMenu.reply.text, /1 - Passer commande/);

    const resInfo = await handleIncomingWhatsappMessage({ supabase, message: { from: '2250701020304', text: '3' } });
    assert.equal(resInfo.state, 'info_menu');

    await handleIncomingWhatsappMessage({ supabase, message: { from: '2250701020304', text: 'MENU' } });
    const resAgent = await handleIncomingWhatsappMessage({ supabase, message: { from: '2250701020304', text: '4' } });
    assert.match(resAgent.reply.text, /https:\/\/wa\.me\/2250799887766/);
  } finally {
    ENV.WHATSAPP_SUPPORT_PHONE = prevSupport;
  }
});

test('parcours complet 2 (création compte auto + publication annonce active)', async () => {
  const supabase = createMockSupabase();
  const from = '2250701020304';
  const mediaLoader = async () => ({ buffer: Buffer.from('fakejpg'), mimeType: 'image/jpeg', ext: 'jpg' });

  const steps = [
    { text: '2' }, // déclenche création de compte
    { text: 'Kouassi Yao' },
    { text: 'lobia' }, // résolu en 'Lobia' puis démarre publish_title
    { text: 'iPhone 13 Pro 128 Go' },
    { text: '185000' },
    { text: '1' }, // electronics
    { text: '2' }, // like_new
    { text: '1' }, // garder Lobia
    { text: 'PASSER' }, // description auto
    { text: '', mediaId: 'img_1' },
    { text: 'OK' },
    { text: '1' }, // numéro WhatsApp
    { text: '1' }, // publier
  ];

  let last;
  for (const step of steps) {
    last = await handleIncomingWhatsappMessage({ supabase, message: { from, ...step }, mediaLoader });
  }

  assert.equal(last.state, 'menu');
  assert.match(last.reply.text, /Annonce publiée avec succès/);
  assert.equal(supabase.state.users.length, 1);
  assert.equal(supabase.state.users[0].district, 'Lobia');
  assert.equal(supabase.state.listings.length, 1);
  assert.equal(supabase.state.listings[0].status, 'active');
  assert.equal(supabase.state.listings[0].price, 185000);
  assert.equal(supabase.state.listings[0].photos.length, 1);
});

test('parcours complet 1 (commande Mobile Money lien + commande COD lien suivi)', async () => {
  const buyerId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const sellerId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const listingId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
  const supabase = createMockSupabase({
    users: [
      { id: buyerId, full_name: 'Aya Koné', phone: '0501020304', district: 'Lobia', email: 'aya@test.ci', banned: false },
      { id: sellerId, full_name: 'Boutique Daloa', phone: '0709090909', district: 'Commerce', shop_latitude: 6.877, shop_longitude: -6.45, pro_until: null, banned: false },
    ],
    listings: [
      { id: listingId, user_id: sellerId, title: 'Casque Bluetooth JBL', price: 15000, category: 'electronics', district: 'Commerce', stock: 4, status: 'active', variants: [] },
    ],
  });

  const prevFetch = global.fetch;
  ENV.FUSION_API_URL = 'https://pay.moneyfusion.test/pay/';
  ENV.PAYMENT_PROVIDER = 'moneyfusion';
  global.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ statut: true, token: 'mf_tok_123', url: 'https://pay.moneyfusion.test/checkout/mf_tok_123' }),
  });

  try {
    const from = '2250501020304';
    // 1) Commande Mobile Money via recherche mot-clé
    for (const msg of [
      { text: '1' },
      { text: 'Casque' },
      { text: '1' }, // quantité
      { text: '1' }, // livraison
      { text: '', location: { latitude: 6.88, longitude: -6.45, name: 'Lobia' } },
    ]) {
      await handleIncomingWhatsappMessage({ supabase, message: { from, ...msg } });
    }
    const mmRes = await handleIncomingWhatsappMessage({ supabase, message: { from, text: '1' } });
    assert.equal(mmRes.state, 'menu');
    assert.match(mmRes.reply.text, /https:\/\/pay\.moneyfusion\.test\/checkout\/mf_tok_123/);
    assert.equal(supabase.state.escrows.length, 1);

    // 2) Commande COD via code court
    for (const msg of [
      { text: '1' },
      { text: 'https://daloamarket.com/l/cccccccc' },
      { text: '1' },
      { text: '2' }, // retrait boutique
    ]) {
      await handleIncomingWhatsappMessage({ supabase, message: { from, ...msg } });
    }
    const codRes = await handleIncomingWhatsappMessage({ supabase, message: { from, text: '2' } });
    assert.equal(codRes.state, 'menu');
    assert.match(codRes.reply.text, /\/suivi\/33333333-3333-3333-3333-333333333333/);
    assert.equal(supabase.state.codCalls.length, 1);
  } finally {
    global.fetch = prevFetch;
  }
});
