/**
 * Parcours guidé WhatsApp pour rechercher un article, commander et recevoir les liens.
 */

const { ENV } = require('../config/env');
const { buildOrderQuote } = require('../services/quote');
const { resolveDistrictName } = require('./account-service');
const { formatFcfa, buildMainMenuReply } = require('./catalog-options');
const { createOnlinePaymentForWhatsapp, createCodOrderForWhatsapp } = require('./order-payment-helper');
const {
  searchActiveListings,
  getActiveVariants,
  buildListingSelectionReply,
} = require('./order-search-helper');

function proceedAfterListingPicked({ listing, user }) {
  if (listing.user_id === user.id) {
    return {
      state: 'order_search',
      draft: {},
      reply: { text: '⚠️ Vous ne pouvez pas commander votre propre annonce. Envoyez un autre mot-clé ou lien :' },
    };
  }

  const activeVariants = getActiveVariants(listing);
  const draft = { listing, variant: null, quantity: 1 };

  if (activeVariants.length > 0) {
    const lines = activeVariants.map((v, i) => `${i + 1} - ${v.label} (${formatFcfa(v.price ?? listing.price)})`);
    return {
      state: 'order_variant',
      draft: { ...draft, variants: activeVariants },
      reply: { text: ['🎛️ Choisissez une option :', '', ...lines].join('\n') },
    };
  }

  return {
    state: 'order_quantity',
    draft,
    reply: {
      text: `🛒 *${listing.title}* (${formatFcfa(listing.price)})\nStock dispo : ${listing.stock}\n\nQuelle *quantité* souhaitez-vous ? (tapez *1*, *2*...)`,
      buttons: [{ id: '1', title: '1 unité' }],
    },
  };
}

/**
 * Démarre le flux de commande (ou la création de compte préalable si absent).
 * @param {{ user: object | null }} params
 */
function startOrderFlow({ user }) {
  if (!user) {
    return {
      state: 'account_name',
      draft: { nextFlow: 'order' },
      reply: {
        text: [
          '👤 Pour commander, créons d’abord votre compte DaloaMarket en 20 secondes.',
          'Quel est votre *nom complet* ? (ex: Aya Koné)',
        ].join('\n'),
      },
    };
  }
  return {
    state: 'order_search',
    draft: {},
    reply: {
      text: [
        '🛒 *Passer une commande*',
        'Envoyez le *lien ou code court* de l’annonce, ou tapez un *mot-clé* (ex: iPhone, robe, casque).',
      ].join('\n'),
    },
  };
}

async function computeAndPromptPayment({ supabase, draft }) {
  const { listing, variant, quantity, deliveryMode, deliveryAddress, deliveryDistrict, deliveryLat, deliveryLng } = draft;
  const { data: phaseRow } = await supabase.from('system_settings').select('value').eq('key', 'phase_config').maybeSingle();
  const phaseConfig = phaseRow?.value || {};

  const isDigital = listing.category === 'digital';
  const rawItem = {
    listing_id: listing.id,
    variant_id: variant?.id || null,
    quantity,
    delivery_mode: isDigital ? 'pickup_point' : deliveryMode,
    delivery_address: deliveryAddress || deliveryDistrict || 'Daloa',
    delivery_district: deliveryDistrict || null,
    delivery_lat: deliveryLat ?? null,
    delivery_lng: deliveryLng ?? null,
    payment_method: 'mobile_money',
  };

  const onlineQuote = await buildOrderQuote(supabase, { rawItems: [rawItem], phaseConfig });
  const totalOnline = onlineQuote.totals.total_amount;
  const deliveryFee = onlineQuote.totals.delivery_total;
  const allowCod = isDigital ? false : (phaseConfig.allow_cod_for_all !== false);

  const lines = [
    '💳 *Récapitulatif & Paiement*',
    `• Article : *${listing.title}* x${quantity}`,
    `• Produits : ${formatFcfa(onlineQuote.totals.product_total)}`,
    `• Livraison : ${formatFcfa(deliveryFee)}`,
    `• Frais Mobile Money : ${formatFcfa(onlineQuote.totals.buyer_fee_total)}`,
    `• *Total en ligne : ${formatFcfa(totalOnline)}*`,
    '',
    '1 - Payer par Mobile Money (recevoir le lien)',
    ...(allowCod ? [`2 - Payer à la livraison (${formatFcfa(onlineQuote.totals.product_total + deliveryFee)})`] : []),
    '3 - Annuler',
  ];

  const buttons = [{ id: '1', title: '1 - Mobile Money' }];
  if (allowCod) buttons.push({ id: '2', title: '2 - À la livraison' });
  buttons.push({ id: '3', title: '3 - Annuler' });

  return {
    state: 'order_payment_method',
    draft: { ...draft, allowCod, onlineQuote },
    reply: { text: lines.join('\n'), buttons },
  };
}

async function handlePaymentSelection({ supabase, draft, user, text, host }) {
  const clean = text.toLowerCase();
  const siteUrl = String(ENV.SITE_URL || 'https://daloamarket.com').replace(/\/$/, '');
  const listingUrl = `${siteUrl}/l/${String(draft.listing.id).slice(0, 8)}`;

  if (clean === '3' || clean === 'annuler') {
    return { state: 'menu', draft: {}, reply: buildMainMenuReply(siteUrl) };
  }

  if (clean === '1') {
    const payment = await createOnlinePaymentForWhatsapp({
      supabase,
      user,
      quote: draft.onlineQuote,
      deliveryAddress: draft.deliveryAddress || draft.deliveryDistrict || 'Daloa',
      host,
    });
    return {
      state: 'menu',
      draft: {},
      reply: {
        text: [
          '✅ *Lien de paiement généré !*',
          `💰 Montant : *${formatFcfa(payment.totalAmount)}*`,
          `💳 Payer ici :\n${payment.paymentUrl}`,
          `📦 Annonce : ${listingUrl}`,
          '',
          'Tapez *MENU* pour revenir à l’accueil.',
        ].join('\n'),
      },
    };
  }

  if (clean === '2' && draft.allowCod) {
    const cod = await createCodOrderForWhatsapp({
      supabase,
      payload: {
        p_buyer_id: user.id,
        p_listing_id: draft.listing.id,
        p_quantity: draft.quantity,
        p_delivery_mode: draft.deliveryMode,
        p_payment_method: draft.deliveryMode === 'pickup_point' ? 'cash_at_shop' : 'cod',
        p_delivery_address: draft.deliveryAddress || draft.deliveryDistrict || 'Daloa',
        p_delivery_district: draft.deliveryDistrict || null,
        p_delivery_lat: draft.deliveryLat ?? null,
        p_delivery_lng: draft.deliveryLng ?? null,
        p_variant_id: draft.variant?.id || null,
      },
    });
    const trackUrl = `${siteUrl}/suivi/${cod.orderId}`;
    return {
      state: 'menu',
      draft: {},
      reply: {
        text: [
          '✅ *Commande confirmée (paiement à la livraison) !*',
          `💰 Total à régler : *${formatFcfa(cod.totalAmount)}*`,
          `🔗 Suivre votre commande :\n${trackUrl}`,
          `📦 Annonce : ${listingUrl}`,
        ].join('\n'),
      },
    };
  }

  return { state: 'order_payment_method', draft, reply: { text: '⚠️ Répondez par *1*, *2* ou *3*.' } };
}

/**
 * Traite une étape active du flux de commande.
 * @param {{ supabase: object, session: object, message: object, user: object, host?: string }} ctx
 */
async function handleOrderStep(ctx) {
  const { supabase, session, message, user, host } = ctx;
  const draft = { ...(session.draft || {}) };
  const text = String(message.text || '').trim();
  const state = session.state;

  if (state === 'order_search') {
    const results = await searchActiveListings(supabase, text);
    if (results.length === 0) {
      return { state, draft, reply: { text: '😕 Aucun article actif trouvé. Essayez un autre mot-clé ou lien :' } };
    }
    if (results.length === 1) return proceedAfterListingPicked({ listing: results[0], user });
    return buildListingSelectionReply(results);
  }

  if (state === 'order_pick_listing') {
    const idx = parseInt(text, 10) - 1;
    const list = Array.isArray(draft.searchResults) ? draft.searchResults : [];
    if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
      return { state, draft, reply: { text: `⚠️ Choisissez un numéro entre *1* et *${list.length}*.` } };
    }
    return proceedAfterListingPicked({ listing: list[idx], user });
  }

  if (state === 'order_variant') {
    const idx = parseInt(text, 10) - 1;
    const list = Array.isArray(draft.variants) ? draft.variants : [];
    if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
      return { state, draft, reply: { text: `⚠️ Choisissez une option entre *1* et *${list.length}*.` } };
    }
    const chosen = list[idx];
    return {
      state: 'order_quantity',
      draft: { ...draft, variant: chosen },
      reply: { text: `Option *${chosen.label}* sélectionnée (stock : ${chosen.stock}). Quelle *quantité* voulez-vous ?` },
    };
  }

  if (state === 'order_quantity') {
    const qty = parseInt(text, 10);
    const maxStock = Number(draft.variant?.stock ?? draft.listing?.stock ?? 0);
    if (!Number.isInteger(qty) || qty < 1 || qty > maxStock) {
      return { state, draft, reply: { text: `⚠️ Indiquez une quantité entre *1* et *${maxStock}*.` } };
    }
    draft.quantity = qty;
    if (draft.listing?.category === 'digital') {
      draft.deliveryMode = 'pickup_point';
      draft.deliveryAddress = 'Produit numérique';
      return computeAndPromptPayment({ supabase, draft });
    }
    return {
      state: 'order_delivery_mode',
      draft,
      reply: {
        text: '🚚 *Mode de réception*\n1 - Livraison à domicile (coursier Daloa)\n2 - Retrait en boutique',
        buttons: [
          { id: '1', title: '1 - Livraison' },
          { id: '2', title: '2 - Retrait boutique' },
        ],
      },
    };
  }

  if (state === 'order_delivery_mode') {
    if (text === '2') {
      draft.deliveryMode = 'pickup_point';
      draft.deliveryAddress = 'Retrait en boutique';
      return computeAndPromptPayment({ supabase, draft });
    }
    if (text === '1') {
      draft.deliveryMode = 'delivery';
      return {
        state: 'order_address',
        draft,
        reply: {
          text: '📍 Partagez votre *localisation GPS WhatsApp* (📎 > Localisation) ou tapez votre *quartier et repère* à Daloa :',
        },
      };
    }
    return { state, draft, reply: { text: '⚠️ Répondez par *1* (Livraison) ou *2* (Retrait en boutique).' } };
  }

  if (state === 'order_address') {
    if (message.location && Number.isFinite(message.location.latitude) && Number.isFinite(message.location.longitude)) {
      draft.deliveryLat = message.location.latitude;
      draft.deliveryLng = message.location.longitude;
      draft.deliveryDistrict = user?.district || null;
      draft.deliveryAddress = message.location.address || message.location.name || user?.district || 'Position GPS WhatsApp';
      return computeAndPromptPayment({ supabase, draft });
    }
    if (text.length < 2) {
      return { state, draft, reply: { text: '⚠️ Indiquez votre quartier / adresse précise ou partagez votre position GPS.' } };
    }
    const district = await resolveDistrictName(supabase, text);
    draft.deliveryDistrict = district;
    draft.deliveryAddress = `${text} (${district})`;
    return computeAndPromptPayment({ supabase, draft });
  }

  if (state === 'order_payment_method') {
    return handlePaymentSelection({ supabase, draft, user, text, host });
  }

  return { state: 'menu', draft: {}, reply: buildMainMenuReply(ENV.SITE_URL) };
}

module.exports = {
  startOrderFlow,
  handleOrderStep,
};
