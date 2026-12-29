const rateLimit = require('express-rate-limit');

/**
 * Notifications de nos prestataires et de la base : elles arrivent toutes des
 * mêmes adresses et ont leur propre contrôle (secret, ou relecture du paiement
 * chez le prestataire). Les compter ici en faisait perdre au-delà de 100.
 */
const MACHINE_PATHS = new Set(['/payment-webhook', '/saspay-webhook', '/payout-webhook', '/push/webhook', '/health']);

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  // Les opérateurs mobiles ivoiriens font passer beaucoup de clients par une même
  // adresse, et l'attente d'un paiement interroge le serveur toutes les 3 s.
  max: 600,
  skip: (req) => MACHINE_PATHS.has(req.path),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Trop de requêtes globales. Veuillez patienter.' },
});

const createPaymentLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 10, // Max 10 créations de paiement par minute par IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Trop d\'intentions de paiement générées. Veuillez patienter 1 minute.' },
});

const checkPaymentLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30, // Max 30 vérifications de paiement par minute par IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Trop de vérifications de statut de paiement.' },
});

const payoutLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 5, // Max 5 appels de payout par minute
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Limite de traitement de payouts atteinte.' },
});

// Webhooks de paiement : pas de secret côté MoneyFusion, donc un plafond large.
const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 240,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, message: 'Trop de notifications.' },
});

module.exports = {
  webhookLimiter,
  globalLimiter,
  createPaymentLimiter,
  checkPaymentLimiter,
  payoutLimiter,
};
