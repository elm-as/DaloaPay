/**
 * Orchestrateur principal (machine à états guidée) du bot WhatsApp DaloaMarket.
 */

const { ENV } = require('../config/env');
const {
  INFO_TOPICS,
  buildMainMenuReply,
  buildInfoMenuReply,
  buildSupportReply,
} = require('./catalog-options');
const { loadSession, saveSession } = require('./session-store');
const { findAccountByWhatsappPhone, createWhatsappAccount } = require('./account-service');
const { normalizeWhatsappPhone } = require('./phone-normalizer');
const { downloadWhatsappMedia } = require('./meta-client');
const { startPublishFlow, handlePublishStep } = require('./publish-flow');
const { startOrderFlow, handleOrderStep } = require('./order-flow');

const GLOBAL_RESET_COMMANDS = new Set(['menu', '0', 'annuler', 'accueil', 'bonjour', 'salut', 'hi', 'hello', 'start']);

async function defaultMediaLoader(message) {
  if (message.mediaId) {
    return downloadWhatsappMedia(message.mediaId);
  }
  if (message.mediaUrl) {
    const res = await fetch(message.mediaUrl);
    if (!res.ok) throw new Error(`Téléchargement image simulée impossible (HTTP ${res.status}).`);
    const buf = Buffer.from(await res.arrayBuffer());
    return { buffer: buf, mimeType: 'image/jpeg', ext: 'jpg' };
  }
  throw new Error('Aucune image fournie.');
}

async function handleAccountStep({ supabase, session, message, phone }) {
  const draft = { ...(session.draft || {}) };
  const text = String(message.text || '').trim();

  if (session.state === 'account_name') {
    if (text.length < 2 || text.length > 80) {
      return {
        state: 'account_name',
        draft,
        reply: { text: '⚠️ Entrez votre *nom complet* (entre 2 et 80 caractères, ex: Kouassi Yao) :' },
      };
    }
    draft.fullName = text;
    return {
      state: 'account_district',
      draft,
      reply: { text: '📍 Quel est votre *quartier à Daloa* ? (ex: Lobia, Tazibouo, Orly, Commerce)' },
    };
  }

  if (session.state === 'account_district') {
    if (text.length < 2 || text.length > 60) {
      return {
        state: 'account_district',
        draft,
        reply: { text: '⚠️ Indiquez un nom de quartier valide (ex: Lobia) :' },
      };
    }
    const createdUser = await createWhatsappAccount(supabase, {
      phone,
      fullName: draft.fullName,
      district: text,
    });
    const nextFlow = draft.nextFlow === 'order' ? startOrderFlow({ user: createdUser }) : startPublishFlow({ user: createdUser });
    return {
      ...nextFlow,
      user: createdUser,
      reply: {
        ...nextFlow.reply,
        text: `✅ Compte créé pour *${createdUser.full_name}* (${createdUser.district}) !\n\n${nextFlow.reply.text}`,
      },
    };
  }

  return { state: 'menu', draft: {}, reply: buildMainMenuReply(ENV.SITE_URL) };
}

function handleInfoStep(text) {
  const clean = String(text || '').trim();
  const topic = INFO_TOPICS[clean];
  if (!topic) return { state: 'info_menu', draft: {}, reply: buildInfoMenuReply() };

  const siteUrl = String(ENV.SITE_URL || 'https://daloamarket.com').replace(/\/$/, '');
  const extra = clean === '4' ? `\n${siteUrl}` : '';
  return {
    state: 'info_menu',
    draft: {},
    reply: {
      text: [
        `📌 *${topic.title}*`,
        topic.body + extra,
        '',
        'Répondez *1*, *2*, *3*, *4* pour un autre sujet ou *MENU* pour revenir à l’accueil.',
      ].join('\n'),
    },
  };
}

function routeMainMenu({ text, user }) {
  const clean = String(text || '').trim();
  if (clean === '1') return startOrderFlow({ user });
  if (clean === '2') return startPublishFlow({ user });
  if (clean === '3') return { state: 'info_menu', draft: {}, reply: buildInfoMenuReply() };
  if (clean === '4') {
    return { state: 'menu', draft: {}, reply: buildSupportReply(ENV.WHATSAPP_SUPPORT_PHONE, ENV.SITE_URL) };
  }
  return { state: 'menu', draft: {}, reply: buildMainMenuReply(ENV.SITE_URL) };
}

/**
 * Traite un message WhatsApp entrant et retourne la réponse et le nouvel état.
 * @param {{ supabase: object, message: object, mediaLoader?: Function, host?: string }} params
 * @returns {Promise<{ reply: object, state: string, user: object | null }>}
 */
async function handleIncomingWhatsappMessage({ supabase, message, mediaLoader = defaultMediaLoader, host }) {
  const canonicalPhone = normalizeWhatsappPhone(message?.from);
  if (!canonicalPhone) {
    throw new Error('Numéro WhatsApp expéditeur invalide.');
  }

  let user = await findAccountByWhatsappPhone(supabase, canonicalPhone);
  if (user?.banned) {
    return {
      state: 'menu',
      user,
      reply: { text: '⛔ Ce compte DaloaMarket est suspendu. Contactez le support pour plus d’informations.' },
    };
  }

  const session = await loadSession(supabase, canonicalPhone);
  const text = String(message?.text || '').trim();
  const isMediaOrLocation = Boolean(
    message?.mediaId || message?.mediaUrl || message?.mediaBase64 || message?.location,
  );

  let outcome;
  if (!isMediaOrLocation && GLOBAL_RESET_COMMANDS.has(text.toLowerCase())) {
    outcome = { state: 'menu', draft: {}, reply: buildMainMenuReply(ENV.SITE_URL) };
  } else if (session.state === 'menu') {
    outcome = routeMainMenu({ text, user });
  } else if (session.state === 'info_menu') {
    outcome = handleInfoStep(text);
  } else if (session.state.startsWith('account_')) {
    outcome = await handleAccountStep({ supabase, session, message, phone: canonicalPhone });
    if (outcome.user) user = outcome.user;
  } else if (session.state.startsWith('publish_')) {
    outcome = await handlePublishStep({ supabase, session, message, user, phone: canonicalPhone, mediaLoader });
  } else if (session.state.startsWith('order_')) {
    outcome = await handleOrderStep({ supabase, session, message, user, host });
  } else {
    outcome = { state: 'menu', draft: {}, reply: buildMainMenuReply(ENV.SITE_URL) };
  }

  await saveSession(supabase, {
    phone: canonicalPhone,
    userId: user?.id || session.user_id || null,
    state: outcome.state,
    draft: outcome.draft || {},
  });

  return {
    reply: outcome.reply,
    state: outcome.state,
    user: user || null,
  };
}

module.exports = {
  handleIncomingWhatsappMessage,
};
