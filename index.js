/**
 * API Principale DaloaMarket & DaloaDelivery — Railway Server
 *
 * Architecture modulaire conforme à la charte ElmasCore (< 350 lignes par fichier).
 * Organisation par domaine : config/, middlewares/, services/, routes/.
 */

const dns = require('dns');
const express = require('express');

// Node 18+ fetch() préfère l'IPv6, ce qui fait planter les requêtes vers MoneyFusion sur Render/Railway
dns.setDefaultResultOrder('ipv4first');

const { ENV, getSupabaseAdminClient } = require('./config/env');
const { corsMiddleware, corsOptions } = require('./config/cors');
const cors = require('cors');
const { globalLimiter } = require('./config/rate-limiters');
const { createIpBanMiddleware } = require('./ipBanMiddleware');

// SEO Prerender middleware
const { seoPrerenderMiddleware } = require('./seo/prerenderMiddleware');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// En-têtes de sécurité de base (API JSON et pages pour robots, sans script).
app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  });
  next();
});

// 1. CORS
app.use(corsMiddleware);
app.options('*', cors(corsOptions));

// 2. Limiteur global & Parser JSON (avec conservation du rawBody pour HMAC)
app.use(globalLimiter);
app.use(express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf ? buf.toString('utf8') : '';
  },
}));

// 3. Contrôle du bannissement d'IP
app.use(createIpBanMiddleware(getSupabaseAdminClient()));

// 4. Interception pour les robots SEO (Googlebot, WhatsApp, Facebook...)
app.use(seoPrerenderMiddleware);

// 5. Montage des routeurs par domaine
app.use('/', require('./routes/health'));
app.use('/', require('./routes/quotes'));
app.use('/', require('./routes/payments'));
app.use('/', require('./routes/payment-status'));
app.use('/', require('./routes/payment-webhook'));
app.use('/', require('./routes/payouts'));
app.use('/', require('./routes/payout-webhook'));
app.use('/', require('./routes/notifications'));
app.use('/', require('./routes/notifications-webhook'));
app.use('/', require('./routes/admin-orders'));
app.use('/', require('./routes/admin-analytics'));
app.use('/', require('./routes/engagement'));

// 6. Gestionnaire d'erreurs global
app.use((err, req, res, next) => {
  // Corps illisible ou trop gros : c'est la requête qui est en cause, pas le serveur.
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error('[Server Unhandled Error]:', err);
  res.status(status).json({
    success: false,
    message: status === 500 ? 'Erreur interne du serveur' : 'Requête invalide.',
  });
});

// 7. Démarrage de l'écoute HTTP
const PORT = ENV.PORT;
if (!ENV.FUSION_API_URL) console.error('[Config] FUSION_API_URL manquante : aucun paiement MoneyFusion possible.');
if (!ENV.SUPABASE_URL || !ENV.SUPABASE_SERVICE_ROLE_KEY) console.error('[Config] Accès Supabase incomplet.');
app.listen(PORT, () => console.log(`Payment & Push API running on port ${PORT}`));

// 8. Balayage automatique (toutes les 15 min) des courses acceptées mais non ramassées > 3h30 (210 min)
const STALE_PICKUP_TIMEOUT_MS = 210 * 60 * 1000;
async function sweepStaleAcceptedDeliveries() {
  try {
    const supabase = getSupabaseAdminClient();
    if (!supabase) return;
    const cutoffIso = new Date(Date.now() - STALE_PICKUP_TIMEOUT_MS).toISOString();
    const { data: staleRows } = await supabase
      .from('delivery_assignments')
      .select('id, accepted_at, updated_at, created_at')
      .eq('status', 'accepted');

    if (!Array.isArray(staleRows) || staleRows.length === 0) return;

    const expiredIds = staleRows
      .filter((row) => {
        const ts = row.accepted_at || row.updated_at || row.created_at;
        return ts && new Date(ts).toISOString() <= cutoffIso;
      })
      .map((row) => row.id);

    if (expiredIds.length === 0) return;

    const { error } = await supabase
      .from('delivery_assignments')
      .update({
        status: 'awaiting_pickup',
        delivery_person_id: null,
        accepted_at: null,
        pickup_otp_attempts: 0,
        updated_at: new Date().toISOString(),
      })
      .in('id', expiredIds)
      .eq('status', 'accepted');

    if (!error) {
      console.log(`[Delivery Timeout Sweep] ${expiredIds.length} course(s) remise(s) en ligne après 3h30 sans retrait.`);
    }
  } catch (err) {
    console.warn('[Delivery Timeout Sweep] Erreur non-bloquante:', err.message);
  }
}

setInterval(sweepStaleAcceptedDeliveries, 15 * 60 * 1000);
setTimeout(sweepStaleAcceptedDeliveries, 10_000);

module.exports = app;
