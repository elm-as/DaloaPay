/**
 * Parcours guidé WhatsApp pour publier une annonce sur DaloaMarket.
 */

const crypto = require('crypto');
const { ENV } = require('../config/env');
const { resolveDistrictName } = require('./account-service');
const {
  formatFcfa,
  resolveCategoryChoice,
  resolveConditionChoice,
  buildMainMenuReply,
  buildCategoryPrompt,
  buildConditionPrompt,
} = require('./catalog-options');
const { isValidIvorianPhone, toLocalIvorianPhone, normalizeWhatsappPhone } = require('./phone-normalizer');

const MAX_PHOTOS = 5;

function parsePriceFcfa(raw) {
  const digits = String(raw || '').replace(/[^\d]/g, '');
  if (!digits) return NaN;
  return parseInt(digits, 10);
}

function buildDistrictPrompt(user) {
  const known = user?.district ? `1 - Garder mon quartier (*${user.district}*)\n` : '';
  return {
    text: [
      '📍 *Étape 5/8 — Quartier à Daloa*',
      `${known}Ou tapez le nom du quartier où se trouve l’article (ex: Lobia, Tazibouo, Commerce).`,
    ].join('\n'),
  };
}

function buildContactPrompt(defaultPhone) {
  const local = toLocalIvorianPhone(defaultPhone) || defaultPhone;
  return {
    text: [
      '📞 *Étape 8/8 — Numéro de contact*',
      `1 - Utiliser ce numéro (*${local}*)`,
      'Ou tapez un autre numéro ivoirien à 10 chiffres (ex: 0701020304).',
    ].join('\n'),
    buttons: [{ id: '1', title: `Utiliser ${local}`.slice(0, 20) }],
  };
}

function buildConfirmReply(draft) {
  const summary = [
    '📝 *Récapitulatif de votre annonce*',
    `• *Titre :* ${draft.title}`,
    `• *Prix :* ${formatFcfa(draft.price)}`,
    `• *Catégorie :* ${draft.categoryLabel}`,
    `• *État :* ${draft.conditionLabel}`,
    `• *Quartier :* ${draft.district}`,
    `• *Photos :* ${draft.photos.length}`,
    `• *Contact :* ${draft.contactPhone}`,
    '',
    '1 - Publier maintenant',
    '2 - Annuler',
  ].join('\n');

  return {
    text: summary,
    buttons: [
      { id: '1', title: '1 - Publier' },
      { id: '2', title: '2 - Annuler' },
    ],
  };
}

async function uploadPhotoToStorage({ supabase, userId, listingId, photoIndex, media }) {
  const path = `${userId}/${listingId}/${Date.now()}_${photoIndex}.${media.ext || 'jpg'}`;
  const { error } = await supabase.storage
    .from('listings')
    .upload(path, media.buffer, { contentType: media.mimeType || 'image/jpeg', upsert: false });

  if (error) {
    throw new Error(`Erreur envoi photo Storage: ${error.message}`);
  }
  const { data } = supabase.storage.from('listings').getPublicUrl(path);
  return data.publicUrl;
}

/**
 * Démarre le flux de publication (ou la création de compte préalable si absent).
 * @param {{ user: object | null }} params
 */
function startPublishFlow({ user }) {
  if (!user) {
    return {
      state: 'account_name',
      draft: { nextFlow: 'publish' },
      reply: {
        text: [
          '👤 Vous n’avez pas encore de compte DaloaMarket lié à ce numéro.',
          'Créons votre compte gratuitement en 20 secondes avant de publier !',
          '',
          'Quel est votre *nom complet* ? (ex: Kouassi Yao)',
        ].join('\n'),
      },
    };
  }

  return {
    state: 'publish_title',
    draft: { listingId: crypto.randomUUID(), photos: [] },
    reply: {
      text: [
        '📦 *Publication d’annonce — Étape 1/8*',
        'Quel est le *nom (titre)* de votre article ?',
        '(ex: iPhone 13 Pro 128 Go, Robe soirée taille M)',
      ].join('\n'),
    },
  };
}

async function handlePhotosStep({ supabase, session, message, user, phone, mediaLoader }) {
  const draft = { ...(session.draft || {}), photos: [...(session.draft?.photos || [])] };
  const clean = String(message.text || '').trim().toLowerCase();

  if (message.mediaId || message.mediaUrl || message.mediaBase64) {
    if (draft.photos.length >= MAX_PHOTOS) {
      return { state: 'publish_contact_phone', draft, reply: buildContactPrompt(user?.phone || phone) };
    }
    const media = await mediaLoader(message);
    const publicUrl = await uploadPhotoToStorage({
      supabase,
      userId: user.id,
      listingId: draft.listingId,
      photoIndex: draft.photos.length,
      media,
    });
    draft.photos.push(publicUrl);

    if (draft.photos.length >= MAX_PHOTOS) {
      return {
        state: 'publish_contact_phone',
        draft,
        reply: {
          text: `✅ ${MAX_PHOTOS} photos enregistrées (maximum atteint).\n\n${buildContactPrompt(user?.phone || phone).text}`,
          buttons: buildContactPrompt(user?.phone || phone).buttons,
        },
      };
    }

    return {
      state: 'publish_photos',
      draft,
      reply: {
        text: `📸 Photo ${draft.photos.length}/${MAX_PHOTOS} ajoutée !\nEnvoyez une autre photo ou répondez *OK* pour continuer.`,
        buttons: [{ id: 'OK', title: 'OK - Terminer' }],
      },
    };
  }

  if (['ok', 'terminer', 'fini', 'done', 'suivant'].includes(clean)) {
    if (draft.photos.length === 0) {
      return {
        state: 'publish_photos',
        draft,
        reply: { text: '⚠️ Envoyez au moins *1 photo* de votre article avant de taper *OK*.' },
      };
    }
    return { state: 'publish_contact_phone', draft, reply: buildContactPrompt(user?.phone || phone) };
  }

  return {
    state: 'publish_photos',
    draft,
    reply: { text: '📸 Veuillez envoyer une *photo* de l’article, ou tapez *OK* si vous avez déjà envoyé vos photos.' },
  };
}

async function finalizeListingPublication({ supabase, draft, user }) {
  const payload = {
    id: draft.listingId,
    user_id: user.id,
    title: draft.title,
    price: draft.price,
    original_price: null,
    description: draft.description,
    category: draft.category,
    condition: draft.condition,
    district: draft.district,
    contact_phone: draft.contactPhone,
    stock: 1,
    variants: [],
    photos: draft.photos,
    status: 'active',
  };

  const { data, error } = await supabase
    .from('listings')
    .insert(payload)
    .select('id')
    .single();

  if (error || !data) {
    throw new Error(error?.message || 'Impossible de publier l’annonce.');
  }

  const shortId = String(data.id).slice(0, 8);
  const siteUrl = String(ENV.SITE_URL || 'https://daloamarket.com').replace(/\/$/, '');
  const listingUrl = `${siteUrl}/l/${shortId}`;

  return {
    state: 'menu',
    draft: {},
    reply: {
      text: [
        '🎉 *Annonce publiée avec succès !*',
        `🔗 Lien de votre annonce :\n${listingUrl}`,
        '',
        'Tapez *MENU* pour revenir à l’accueil.',
      ].join('\n'),
    },
  };
}

/**
 * Traite une étape active du flux de publication d'annonce.
 * @param {{ supabase: object, session: object, message: object, user: object, phone: string, mediaLoader: Function }} ctx
 */
async function handlePublishStep(ctx) {
  const { supabase, session, message, user, phone } = ctx;
  const draft = { ...(session.draft || {}) };
  const text = String(message.text || '').trim();
  const state = session.state;

  if (state === 'publish_title') {
    if (text.length < 3 || text.length > 100) {
      return { state, draft, reply: { text: '⚠️ Le titre doit faire entre 3 et 100 caractères. Réessayez :' } };
    }
    draft.title = text;
    return {
      state: 'publish_price',
      draft,
      reply: { text: '💰 *Étape 2/8 — Prix*\nQuel est le prix en *FCFA* ? (minimum 300, ex: 15000)' },
    };
  }

  if (state === 'publish_price') {
    const price = parsePriceFcfa(text);
    if (!Number.isFinite(price) || price < 300) {
      return { state, draft, reply: { text: '⚠️ Entrez un prix valide d’au moins *300 FCFA* (ex: 12500) :' } };
    }
    draft.price = price;
    return { state: 'publish_category', draft, reply: buildCategoryPrompt() };
  }

  if (state === 'publish_category') {
    const cat = resolveCategoryChoice(text);
    if (!cat) return { state, draft, reply: buildCategoryPrompt() };
    draft.category = cat.id;
    draft.categoryLabel = cat.label;
    return { state: 'publish_condition', draft, reply: buildConditionPrompt() };
  }

  if (state === 'publish_condition') {
    const cond = resolveConditionChoice(text);
    if (!cond) return { state, draft, reply: buildConditionPrompt() };
    draft.condition = cond.id;
    draft.conditionLabel = cond.label;
    return { state: 'publish_district', draft, reply: buildDistrictPrompt(user) };
  }

  if (state === 'publish_district') {
    if (text === '1' && user?.district) {
      draft.district = user.district;
    } else if (text.length < 2 || text.length > 60) {
      return { state, draft, reply: buildDistrictPrompt(user) };
    } else {
      draft.district = await resolveDistrictName(supabase, text);
    }
    return {
      state: 'publish_description',
      draft,
      reply: {
        text: '✍️ *Étape 6/8 — Description*\nDécrivez brièvement votre article, ou tapez *PASSER* pour continuer.',
        buttons: [{ id: 'PASSER', title: 'PASSER' }],
      },
    };
  }

  if (state === 'publish_description') {
    if (!text) return { state, draft, reply: { text: '⚠️ Tapez une courte description ou *PASSER*.' } };
    const skip = ['passer', 'skip', '1'].includes(text.toLowerCase());
    draft.description = skip
      ? `${draft.title} (${draft.conditionLabel}) disponible à ${draft.district}.`
      : text.slice(0, 2000);
    return {
      state: 'publish_photos',
      draft,
      reply: { text: `📸 *Étape 7/8 — Photos (1 à ${MAX_PHOTOS})*\nEnvoyez maintenant les photos de l’article, puis tapez *OK*.` },
    };
  }

  if (state === 'publish_photos') {
    return handlePhotosStep(ctx);
  }

  if (state === 'publish_contact_phone') {
    const defaultLocal = toLocalIvorianPhone(user?.phone || phone) || normalizeWhatsappPhone(phone);
    if (text === '1') {
      draft.contactPhone = defaultLocal;
    } else if (isValidIvorianPhone(text)) {
      draft.contactPhone = toLocalIvorianPhone(text);
    } else {
      return { state, draft, reply: { text: '⚠️ Numéro invalide. Tapez *1* ou un numéro ivoirien à 10 chiffres (ex: 0701020304) :' } };
    }
    return { state: 'publish_confirm', draft, reply: buildConfirmReply(draft) };
  }

  if (state === 'publish_confirm') {
    const clean = text.toLowerCase();
    if (['1', 'publier', 'oui', 'confirmer'].includes(clean)) {
      return finalizeListingPublication({ supabase, draft, user });
    }
    if (['2', 'annuler', 'non'].includes(clean)) {
      return { state: 'menu', draft: {}, reply: buildMainMenuReply(ENV.SITE_URL) };
    }
    return { state, draft, reply: buildConfirmReply(draft) };
  }

  return { state: 'menu', draft: {}, reply: buildMainMenuReply(ENV.SITE_URL) };
}

module.exports = {
  startPublishFlow,
  handlePublishStep,
};
