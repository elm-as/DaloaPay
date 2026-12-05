/**
 * Routes HTTP WhatsApp Cloud API (webhook Meta + simulateur admin).
 */

const express = require('express');
const router = express.Router();
const { ENV, getSupabaseAdminClient, secretMatches } = require('../config/env');
const { whatsappWebhookLimiter } = require('../config/rate-limiters');
const { requireAdminSecret } = require('../middlewares/auth');
const {
  verifyMetaSignature,
  extractIncomingMessages,
  sendWhatsappReply,
} = require('../whatsapp/meta-client');
const { claimIncomingMessage } = require('../whatsapp/session-store');
const { handleIncomingWhatsappMessage } = require('../whatsapp/bot-engine');

async function processWebhookPayload(payload, host) {
  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    console.error('[WhatsApp Webhook] Supabase admin client indisponible.');
    return;
  }

  const messages = extractIncomingMessages(payload);
  for (const message of messages) {
    try {
      const claimed = await claimIncomingMessage(supabase, {
        messageId: message.messageId,
        phone: message.from,
      });
      if (!claimed) continue;

      const result = await handleIncomingWhatsappMessage({ supabase, message, host });
      await sendWhatsappReply({ to: message.from, reply: result.reply });
    } catch (err) {
      console.error(`[WhatsApp Bot] Erreur traitement message ${message.messageId}:`, err.message || err);
      await sendWhatsappReply({
        to: message.from,
        reply: { text: '⚠️ Une erreur est survenue. Tapez *MENU* pour reprendre depuis le début.' },
      }).catch((sendErr) => {
        console.error('[WhatsApp Bot] Échec envoi message erreur:', sendErr.message || sendErr);
      });
    }
  }
}

// 1) Vérification initiale du webhook par Meta (Challenge)
router.get('/whatsapp/webhook', (req, res) => {
  if (!ENV.WHATSAPP_VERIFY_TOKEN) {
    return res.status(503).json({ success: false, message: 'WHATSAPP_VERIFY_TOKEN non configuré.' });
  }

  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && secretMatches(token, ENV.WHATSAPP_VERIFY_TOKEN)) {
    return res.status(200).send(String(challenge || ''));
  }
  return res.status(403).json({ success: false, message: 'Token de vérification WhatsApp invalide.' });
});

// 2) Réception des messages entrants Meta Cloud API
router.post('/whatsapp/webhook', whatsappWebhookLimiter, (req, res) => {
  if (!ENV.WHATSAPP_APP_SECRET) {
    return res.status(503).json({ success: false, message: 'WHATSAPP_APP_SECRET non configuré.' });
  }

  const isValid = verifyMetaSignature({
    rawBody: req.rawBody,
    signatureHeader: req.get('x-hub-signature-256'),
    appSecret: ENV.WHATSAPP_APP_SECRET,
  });

  if (!isValid) {
    return res.status(403).json({ success: false, message: 'Signature X-Hub-Signature-256 invalide.' });
  }

  // Meta attend un 200 OK immédiat avant le téléchargement média / écritures BD
  res.status(200).json({ received: true });

  setImmediate(() => {
    processWebhookPayload(req.body, req.get('host')).catch((err) => {
      console.error('[WhatsApp Webhook Async Error]:', err.message || err);
    });
  });
});

// 3) Simulateur admin pour tester tous les parcours sans Meta Business
router.post('/whatsapp/simulate', requireAdminSecret, async (req, res) => {
  try {
    const supabase = getSupabaseAdminClient();
    if (!supabase) {
      return res.status(503).json({ success: false, message: 'DB indisponible.' });
    }

    const { from, text, mediaUrl, mediaBase64, location } = req.body || {};
    if (!from) {
      return res.status(400).json({ success: false, message: 'Champ "from" requis (ex: 2250701020304).' });
    }

    const simulatedMessage = {
      messageId: `sim_${Date.now()}`,
      from: String(from),
      text: String(text || '').trim(),
      mediaId: null,
      mediaUrl: mediaUrl || null,
      mediaBase64: mediaBase64 || null,
      location: location || null,
    };

    const simulateMediaLoader = async (msg) => {
      if (msg.mediaBase64) {
        const cleanB64 = String(msg.mediaBase64).replace(/^data:image\/\w+;base64,/, '');
        return { buffer: Buffer.from(cleanB64, 'base64'), mimeType: 'image/jpeg', ext: 'jpg' };
      }
      if (msg.mediaUrl) {
        const resp = await fetch(msg.mediaUrl);
        if (!resp.ok) throw new Error(`Téléchargement image impossible (HTTP ${resp.status}).`);
        return { buffer: Buffer.from(await resp.arrayBuffer()), mimeType: 'image/jpeg', ext: 'jpg' };
      }
      throw new Error('Aucun média fourni en simulation.');
    };

    const result = await handleIncomingWhatsappMessage({
      supabase,
      message: simulatedMessage,
      mediaLoader: simulateMediaLoader,
      host: req.get('host'),
    });

    return res.json({
      success: true,
      state: result.state,
      userId: result.user?.id || null,
      reply: result.reply,
    });
  } catch (err) {
    console.error('[WhatsApp Simulate Error]:', err.message || err);
    return res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
