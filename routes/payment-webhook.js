const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { checkConfig, getSupabaseAdminClient, ENV } = require('../config/env');
const { webhookLimiter } = require('../config/rate-limiters');
const { checkPaymentNotification } = require('../services/moneyfusion');
const { getCheckoutSession } = require('../services/saspay');
const { createOrderFromEscrow } = require('../services/escrow');
const { isUnderpaid, paidGrossAmount, confirmMonetizationOnce } = require('../services/monetization');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Recherche sécurisée d'une transaction par ID UUID ou par jeton prestataire.
 */
async function findTransactionByIdOrToken(supabase, { table, tokenColumn, rawIdentifier } = {}) {
  const cleanId = String(rawIdentifier || '').trim();
  if (!cleanId || !table || !tokenColumn) return null;

  if (UUID_RE.test(cleanId)) {
    const { data: byId } = await supabase
      .from(table)
      .select('*')
      .eq('id', cleanId)
      .maybeSingle();
    if (byId) return byId;
  }

  const { data: byToken } = await supabase
    .from(table)
    .select('*')
    .eq(tokenColumn, cleanId)
    .maybeSingle();
  return byToken || null;
}

/**
 * Une transaction attend encore son paiement si elle est en cours, ou si elle a
 * été marquée annulée/échouée sans commande : le client peut payer plus tard
 * depuis la même page du prestataire, et cet argent ne doit pas se perdre.
 */
function isAwaitingPayment(tx, isOrder) {
  if (!isOrder) return tx.status !== 'confirmed';
  return tx.status === 'pending' || (tx.status === 'cancelled' && !tx.order_id);
}

/**
 * Traitement des webhooks MoneyFusion
 */
async function handleMoneyFusionWebhook(req, res, personal) {
  const transactionId = personal?.transactionId;
  const type = personal?.type;

  if (!transactionId || !type) return res.status(400).json({ ok: false, message: 'Données de requête invalides' });

  const supabase = getSupabaseAdminClient();
  if (!supabase) return res.status(503).json({ ok: false, message: 'DB indisponible' });

  const isOrder = type === 'order' || type === 'food_order';
  const table = isOrder ? 'escrow_transactions' : 'monetization_transactions';

  const { data: tx, error } = await supabase.from(table).select('*').eq('id', transactionId).maybeSingle();
  if (error || !tx) return res.status(404).json({ ok: false, message: 'Transaction introuvable' });

  if (!isAwaitingPayment(tx, isOrder)) {
    return res.json({ ok: true, message: 'Déjà confirmée' });
  }

  const token = isOrder ? tx.payment_reference : tx.provider_token;
  if (!token) return res.status(400).json({ ok: false, message: 'Token absent' });

  const fusionData = await checkPaymentNotification(token);
  if (!fusionData || fusionData.statut !== true || !fusionData.data) {
    return res.json({ ok: true, status: 'pending' });
  }

  const fusionStatus = fusionData.data.statut;
  const expectedAmount = Number(tx.total_amount ?? tx.amount);
  if (fusionStatus === 'paid' && isUnderpaid(fusionData, expectedAmount)) {
    const paid = paidGrossAmount(fusionData);
    console.warn(`webhook: paiement insuffisant tx=${transactionId} brut=${paid} attendu=${expectedAmount}`);
    return res.json({ ok: true, status: 'underpaid', paid, expected: expectedAmount });
  }

  if (fusionStatus === 'paid') {
    if (isOrder) {
      await createOrderFromEscrow(supabase, tx, personal);
    } else {
      await confirmMonetizationOnce(supabase, tx);
    }
    return res.json({ ok: true, status: 'paid' });
  }

  if (fusionStatus === 'failure' || fusionStatus === 'no paid') {
    // Repas : la commande expire d'elle-même (food_expire_orders). Le séquestre
    // reste en attente pour qu'un paiement tardif soit remboursé.
    if (type === 'food_order') return res.json({ ok: true, status: fusionStatus });
    await supabase.from(table).update({ status: isOrder ? 'cancelled' : 'failed' }).eq('id', transactionId).eq('status', 'pending');
    return res.json({ ok: true, status: fusionStatus });
  }

  return res.json({ ok: true, status: 'pending' });
}

/**
 * Normalise et extrait les signatures candidates d'un en-tête.
 */
function extractCandidateSignatures(signatureHeader) {
  const candidates = new Set();
  const rawSig = String(signatureHeader || '').trim();
  if (!rawSig) return candidates;

  candidates.add(rawSig);

  if (rawSig.startsWith('sha256=')) {
    candidates.add(rawSig.slice(7).trim());
  }
  if (rawSig.startsWith('v1=')) {
    candidates.add(rawSig.slice(3).trim());
  }

  const parts = rawSig.split(',');
  for (const part of parts) {
    const [k, v] = part.split('=').map((s) => s.trim());
    if ((k === 'v1' || k === 'sha256') && v) {
      candidates.add(v);
    }
  }
  return candidates;
}

/**
 * Construit la liste des payloads candidats à signer.
 */
function buildCandidatePayloads(req, timestamp) {
  const rawBody = req.rawBody || (typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}));
  const trimmedBody = (req.rawBody || '').trim();
  const jsonBody = JSON.stringify(req.body || {});

  const payloads = new Set();
  if (rawBody) {
    payloads.add(rawBody);
    if (timestamp) {
      payloads.add(`${timestamp}.${rawBody}`);
      payloads.add(`${timestamp}${rawBody}`);
      payloads.add(`${rawBody}.${timestamp}`);
    }
  }
  if (trimmedBody && trimmedBody !== rawBody) {
    payloads.add(trimmedBody);
    if (timestamp) {
      payloads.add(`${timestamp}.${trimmedBody}`);
    }
  }
  if (jsonBody && jsonBody !== rawBody) {
    payloads.add(jsonBody);
    if (timestamp) {
      payloads.add(`${timestamp}.${jsonBody}`);
    }
  }
  return Array.from(payloads);
}

/**
 * Compare une signature en temps constant si les longueurs correspondent.
 */
function matchesSignature(candidateSig, computedHash) {
  try {
    const sigBuf = Buffer.from(candidateSig, 'utf8');
    const hashBuf = Buffer.from(computedHash, 'utf8');
    return sigBuf.length === hashBuf.length && crypto.timingSafeEqual(sigBuf, hashBuf);
  } catch (err) {
    console.warn('[HMAC Comparison Warn]:', err.message);
    return false;
  }
}

/**
 * Valide la signature HMAC-SHA256 envoyée par SasPay avec tolérance multi-format.
 */
function verifySasPaySignature(req) {
  const secretConfig = (ENV.SASPAY_WEBHOOK_SECRET || '').trim();
  if (!secretConfig) {
    if (process.env.NODE_ENV === 'production') {
      return { valid: false, reason: 'SASPAY_WEBHOOK_SECRET non configuré sur le serveur de production' };
    }
    console.warn('[SasPay Webhook]: secret absent en dev, seule l’API SasPay fait foi');
    return { valid: false, reason: 'SASPAY_WEBHOOK_SECRET non configuré' };
  }

  const sigHeader = req.get('x-webhook-signature') || req.get('x-saspay-signature') || req.get('signature');
  const tsHeader = req.get('x-webhook-timestamp') || req.get('x-saspay-timestamp') || req.get('timestamp');

  const candidateSignatures = extractCandidateSignatures(sigHeader);
  if (candidateSignatures.size === 0) {
    return { valid: false, reason: 'En-têtes de signature manquants' };
  }

  const candidatePayloads = buildCandidatePayloads(req, tsHeader);
  const secrets = secretConfig.split(',').map((s) => s.trim()).filter(Boolean);

  for (const secret of secrets) {
    for (const payload of candidatePayloads) {
      const computedHash = crypto.createHmac('sha256', secret).update(payload).digest('hex');
      for (const sig of candidateSignatures) {
        if (matchesSignature(sig, computedHash)) {
          return { valid: true };
        }
      }
    }
  }

  return { valid: false, reason: 'Signature HMAC invalide' };
}

/**
 * Traitement des webhooks SasPay avec fallback API Zero-Trust
 */
async function handleSasPayWebhook(req, res) {
  const verification = verifySasPaySignature(req);
  if (!verification.valid) {
    console.warn(`[SasPay Webhook]: Signature HMAC non validée (${verification.reason}). Tentative API SasPay...`);
  }

  const payload = req.body;
  const data = payload?.data || payload;
  const metadata = data?.metadata || payload?.metadata || {};
  const transactionId = metadata.transactionId || data?.transaction_id || data?.id;

  const supabase = getSupabaseAdminClient();
  if (!supabase) return res.status(503).json({ ok: false, message: 'DB indisponible' });

  let tx = null;
  let isOrder = true;

  if (transactionId) {
    const escrow = await findTransactionByIdOrToken(supabase, {
      table: 'escrow_transactions',
      tokenColumn: 'payment_reference',
      rawIdentifier: transactionId,
    });
    if (escrow) {
      tx = escrow;
      isOrder = true;
    } else {
      const monTx = await findTransactionByIdOrToken(supabase, {
        table: 'monetization_transactions',
        tokenColumn: 'provider_token',
        rawIdentifier: transactionId,
      });
      if (monTx) {
        tx = monTx;
        isOrder = false;
      }
    }
  }

  if (!tx && data?.id) {
    const monTx = await findTransactionByIdOrToken(supabase, {
      table: 'monetization_transactions',
      tokenColumn: 'provider_token',
      rawIdentifier: data.id,
    });
    if (monTx) {
      tx = monTx;
      isOrder = false;
    }
  }

  if (!tx) {
    return res.status(200).json({ ok: true, message: 'Transaction ignorée' });
  }

  const table = isOrder ? 'escrow_transactions' : 'monetization_transactions';
  if (!isAwaitingPayment(tx, isOrder)) {
    return res.json({ ok: true, message: 'Déjà confirmée' });
  }

  // Seule la session que NOUS avons créée pour cette transaction fait foi. Ne
  // jamais interroger un identifiant venu du corps de la requête : le reçu d'un
  // autre paiement réussi suffirait à valider n'importe quelle commande.
  const token = isOrder ? tx.payment_reference : tx.provider_token;
  const session = token && UUID_RE.test(token) ? await getCheckoutSession(token) : null;
  const isApiPaid = Boolean(
    session?.ok && (['PAID', 'SUCCESS'].includes(session.status) || session.transaction_status === 'SUCCESS')
  );

  if (!verification.valid && !isApiPaid) {
    console.warn(`[SasPay Webhook Rejected]: ${verification.reason} pour tx=${tx.id}`);
    return res.status(403).json({ ok: false, message: verification.reason });
  }

  const isPaid = isApiPaid || (verification.valid && (data?.status === 'SUCCESS' || payload?.event === 'transaction.success'));

  if (isPaid) {
    const expectedAmount = Number(tx.total_amount ?? tx.amount);
    // Un montant absent compte pour zéro : on ne suppose jamais que le compte y est.
    const sessionAmount = Number(isApiPaid ? session.data?.amount ?? data?.amount : data?.amount) || 0;
    if (Number.isFinite(expectedAmount) && expectedAmount > 0 && sessionAmount + 1 < expectedAmount) {
      console.warn(`[SasPay Webhook]: Montant payé insuffisant tx=${tx.id} payé=${sessionAmount} attendu=${expectedAmount}`);
      return res.json({ ok: true, status: 'underpaid', paid: sessionAmount, expected: expectedAmount });
    }

    if (isOrder) {
      await createOrderFromEscrow(supabase, tx, metadata);
    } else {
      await confirmMonetizationOnce(supabase, tx);
    }
    return res.json({ ok: true, status: 'paid' });
  }

  if (session?.ok && ['FAILED', 'CANCELLED', 'EXPIRED'].includes(session.status)) {
    if (tx.order_metadata?.kind === 'food') return res.json({ ok: true, status: session.status });
    await supabase.from(table).update({ status: isOrder ? 'cancelled' : 'failed' }).eq('id', tx.id).eq('status', 'pending');
    return res.json({ ok: true, status: session.status });
  }

  return res.json({ ok: true, status: 'pending' });
}

/**
 * Express 4 n'attrape pas les erreurs asynchrones : sans ce filet, une panne de
 * la base ou du prestataire pendant un webhook arrêtait tout le serveur.
 */
function webhookRoute(handler) {
  return async (req, res) => {
    try {
      checkConfig();
      return await handler(req, res);
    } catch (e) {
      console.error('[Payment Webhook Exception]:', e);
      // 500 : le prestataire renverra la notification.
      return res.status(500).json({ ok: false, message: 'Traitement impossible, réessayez.' });
    }
  };
}

router.post('/payment-webhook', webhookLimiter, webhookRoute((req, res) => {
  const personal = Array.isArray(req.body?.personal_Info) ? req.body.personal_Info[0] : null;
  return personal ? handleMoneyFusionWebhook(req, res, personal) : handleSasPayWebhook(req, res);
}));

router.post('/saspay-webhook', webhookLimiter, webhookRoute(handleSasPayWebhook));

module.exports = router;
