/**
 * Client HTTP léger pour WhatsApp Cloud API (Meta Graph API) + vérification HMAC.
 * Zéro dépendance externe : utilise crypto et fetch natifs de Node.
 */

const crypto = require('crypto');
const { ENV } = require('../config/env');

const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/**
 * Vérifie l'en-tête X-Hub-Signature-256 envoyé par Meta en temps constant.
 * @param {{ rawBody: string, signatureHeader: string, appSecret: string }} params
 * @returns {boolean}
 */
function verifyMetaSignature({ rawBody, signatureHeader, appSecret }) {
  if (!appSecret || !signatureHeader || typeof rawBody !== 'string') return false;
  const header = String(signatureHeader).trim();
  if (!header.startsWith('sha256=')) return false;

  const expectedHex = crypto.createHmac('sha256', appSecret).update(rawBody, 'utf8').digest('hex');
  const expectedBuf = Buffer.from(`sha256=${expectedHex}`, 'utf8');
  const receivedBuf = Buffer.from(header, 'utf8');

  if (expectedBuf.length !== receivedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

function normalizeSingleMessage(msg, profileName) {
  const base = {
    messageId: msg.id,
    from: msg.from,
    profileName: profileName || '',
    type: msg.type || 'text',
    text: '',
    mediaId: null,
    mimeType: null,
    location: null,
  };

  if (msg.type === 'text') {
    return { ...base, text: String(msg.text?.body || '').trim() };
  }
  if (msg.type === 'interactive') {
    const btn = msg.interactive?.button_reply;
    const list = msg.interactive?.list_reply;
    const replyId = btn?.id || list?.id || btn?.title || list?.title || '';
    return { ...base, text: String(replyId).trim() };
  }
  if (msg.type === 'button') {
    return { ...base, text: String(msg.button?.payload || msg.button?.text || '').trim() };
  }
  if (msg.type === 'image') {
    return {
      ...base,
      text: String(msg.image?.caption || '').trim(),
      mediaId: msg.image?.id || null,
      mimeType: msg.image?.mime_type || 'image/jpeg',
    };
  }
  if (msg.type === 'location') {
    return {
      ...base,
      location: {
        latitude: Number(msg.location?.latitude),
        longitude: Number(msg.location?.longitude),
        name: msg.location?.name || '',
        address: msg.location?.address || '',
      },
    };
  }
  return base;
}

/**
 * Extrait la liste normalisée des messages entrants depuis un webhook Meta.
 * @param {object} payload
 * @returns {Array<object>}
 */
function extractIncomingMessages(payload) {
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  const results = [];

  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const value = change?.value;
      const contacts = Array.isArray(value?.contacts) ? value.contacts : [];
      const messages = Array.isArray(value?.messages) ? value.messages : [];
      const defaultName = contacts[0]?.profile?.name || '';

      for (const msg of messages) {
        if (!msg?.id || !msg?.from) continue;
        results.push(normalizeSingleMessage(msg, defaultName));
      }
    }
  }
  return results;
}

/**
 * Construit le corps JSON attendu par Graph API à partir d'une réponse interne.
 * @param {{ to: string, reply: { text: string, buttons?: Array, list?: object } }} params
 * @returns {object}
 */
function buildMetaPayload({ to, reply }) {
  const bodyText = String(reply?.text || '').slice(0, 4096);

  if (Array.isArray(reply?.buttons) && reply.buttons.length >= 1 && reply.buttons.length <= 3) {
    return {
      messaging_product: 'whatsapp',
      to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: bodyText.slice(0, 1024) },
        action: {
          buttons: reply.buttons.map((b) => ({
            type: 'reply',
            reply: { id: String(b.id).slice(0, 256), title: String(b.title).slice(0, 20) },
          })),
        },
      },
    };
  }

  if (reply?.list && Array.isArray(reply.list.rows) && reply.list.rows.length > 0) {
    return {
      messaging_product: 'whatsapp',
      to,
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: bodyText.slice(0, 1024) },
        action: {
          button: String(reply.list.buttonText || 'Choisir').slice(0, 20),
          sections: [
            {
              title: String(reply.list.sectionTitle || 'Options').slice(0, 24),
              rows: reply.list.rows.slice(0, 10).map((row) => ({
                id: String(row.id).slice(0, 200),
                title: String(row.title).slice(0, 24),
                description: row.description ? String(row.description).slice(0, 72) : undefined,
              })),
            },
          ],
        },
      },
    };
  }

  return {
    messaging_product: 'whatsapp',
    to,
    type: 'text',
    text: { preview_url: false, body: bodyText },
  };
}

/**
 * Envoie une réponse WhatsApp via Meta Cloud API.
 * Si les tokens Meta ne sont pas configurés, retourne { sent: false, simulated: true }.
 * @param {{ to: string, reply: object }} params
 */
async function sendWhatsappReply({ to, reply }) {
  if (!ENV.WHATSAPP_ACCESS_TOKEN || !ENV.WHATSAPP_PHONE_NUMBER_ID) {
    return { sent: false, simulated: true };
  }

  const endpoint = `https://graph.facebook.com/${ENV.WHATSAPP_API_VERSION}/${ENV.WHATSAPP_PHONE_NUMBER_ID}/messages`;
  const payload = buildMetaPayload({ to, reply });
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ENV.WHATSAPP_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(data?.error?.message || `Meta API HTTP ${res.status}`);
    }
    return { sent: true, data };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Télécharge une image envoyée sur WhatsApp depuis Meta Media API.
 * @param {string} mediaId
 * @returns {Promise<{ buffer: Buffer, mimeType: string, ext: string }>}
 */
async function downloadWhatsappMedia(mediaId) {
  if (!mediaId) throw new Error('Identifiant média WhatsApp manquant.');
  if (!ENV.WHATSAPP_ACCESS_TOKEN) {
    throw new Error('WHATSAPP_ACCESS_TOKEN requis pour télécharger un média Meta.');
  }

  const metaController = new AbortController();
  const metaTimer = setTimeout(() => metaController.abort(), 15000);
  let mediaInfo;

  try {
    const infoRes = await fetch(
      `https://graph.facebook.com/${ENV.WHATSAPP_API_VERSION}/${encodeURIComponent(mediaId)}`,
      {
        headers: { Authorization: `Bearer ${ENV.WHATSAPP_ACCESS_TOKEN}` },
        signal: metaController.signal,
      },
    );
    mediaInfo = await infoRes.json().catch(() => null);
    if (!infoRes.ok || !mediaInfo?.url) {
      throw new Error(mediaInfo?.error?.message || 'Impossible de récupérer l’URL du média Meta.');
    }
  } finally {
    clearTimeout(metaTimer);
  }

  const binController = new AbortController();
  const binTimer = setTimeout(() => binController.abort(), 20000);

  try {
    const binRes = await fetch(mediaInfo.url, {
      headers: { Authorization: `Bearer ${ENV.WHATSAPP_ACCESS_TOKEN}` },
      signal: binController.signal,
    });
    if (!binRes.ok) throw new Error(`Téléchargement média Meta échoué (HTTP ${binRes.status}).`);

    const arrayBuffer = await binRes.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    if (buffer.length === 0 || buffer.length > MAX_MEDIA_BYTES) {
      throw new Error('Image vide ou supérieure à 8 Mo.');
    }

    const mimeType = String(mediaInfo.mime_type || binRes.headers.get('content-type') || 'image/jpeg')
      .split(';')[0]
      .trim()
      .toLowerCase();
    const ext = MIME_TO_EXT[mimeType] || 'jpg';
    return { buffer, mimeType, ext };
  } finally {
    clearTimeout(binTimer);
  }
}

module.exports = {
  verifyMetaSignature,
  extractIncomingMessages,
  buildMetaPayload,
  sendWhatsappReply,
  downloadWhatsappMedia,
};
