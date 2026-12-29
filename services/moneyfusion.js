const { ENV } = require('../config/env');

/**
 * Vérifie le statut d'un paiement auprès de MoneyFusion
 * @param {string} token - Token de paiement MoneyFusion
 */
async function checkPaymentNotification(token) {
  if (!token) return null;
  const fusionUrl = `https://pay.moneyfusion.net/paiementNotif/${token}`;
  const fusionRes = await fetch(fusionUrl, {
    headers: {
      'Accept': 'application/json',
      'User-Agent': 'DaloaMarket-Server/1.0',
    },
    signal: AbortSignal.timeout(15000),
  });
  return await fusionRes.json().catch(() => null);
}

/**
 * Envoie une demande d'initialisation de paiement à MoneyFusion
 * @param {object} payload - Données du panier et client
 */
async function createPaymentSession(payload) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 25000);

  try {
    const fusionRes = await fetch(ENV.FUSION_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'User-Agent': 'DaloaMarket-Server/1.0',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const rawText = await fusionRes.text();
    const data = (() => {
      try {
        return JSON.parse(rawText);
      } catch {
        return null;
      }
    })();
    return { ok: fusionRes.ok, status: fusionRes.status, data };
  } finally {
    clearTimeout(timeoutId);
  }
}

// Erreurs où la demande n'a pas pu quitter le serveur : aucun argent envoyé.
const NOT_SENT_CODES = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'];

/**
 * Envoie une demande de virement (withdraw) à MoneyFusion.
 *
 * MoneyFusion n'offre pas de clé d'idempotence. Quand on ne sait pas si la
 * demande est passée (délai dépassé, coupure, erreur 5xx), le résultat porte
 * `uncertain: true` et le virement ne doit surtout pas être relancé tout seul.
 * @param {object} payload - Coordonnées du bénéficiaire et montant
 * @param {string} privateKey - Clé privée MoneyFusion
 */
async function sendWithdraw(payload, privateKey) {
  let response;
  let text;
  try {
    response = await fetch('https://pay.moneyfusion.net/api/v1/withdraw', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'moneyfusion-private-key': privateKey,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30000),
    });
    text = await response.text();
  } catch (err) {
    const code = err?.cause?.code || (typeof err?.code === 'string' ? err.code : err?.name);
    return { statut: false, uncertain: !NOT_SENT_CODES.includes(code), message: `Connexion à MoneyFusion interrompue (${code})` };
  }
  try {
    return JSON.parse(text);
  } catch {
    return {
      statut: false,
      uncertain: response.status >= 500 || response.ok,
      message: `Serveur MoneyFusion indisponible (HTTP ${response.status} - non JSON)`,
      raw: text.slice(0, 200),
    };
  }
}

module.exports = {
  checkPaymentNotification,
  createPaymentSession,
  sendWithdraw,
};
