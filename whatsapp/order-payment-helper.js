/**
 * Exécution des paiements (Mobile Money ou COD) pour les commandes WhatsApp.
 * Réutilise directement les services quote, moneyfusion et saspay du serveur.
 */

const { ENV } = require('../config/env');
const { createPaymentSession } = require('../services/moneyfusion');
const { createCheckoutSession } = require('../services/saspay');
const { saveQuote, markQuoteUsed } = require('../services/quote');
const { toLocalIvorianPhone } = require('./phone-normalizer');

function normalizePaymentPhone(phone) {
  const local = toLocalIvorianPhone(phone);
  return local || '0700000000';
}

/**
 * Crée une session de paiement Mobile Money et renvoie le lien de paiement.
 * @param {{ supabase: object, user: object, quote: object, deliveryAddress: string, host?: string }} params
 * @returns {Promise<{ paymentUrl: string, transactionId: string, totalAmount: number }>}
 */
async function createOnlinePaymentForWhatsapp({ supabase, user, quote, deliveryAddress, host }) {
  const { data: settingsRows } = await supabase
    .from('system_settings')
    .select('key, value')
    .in('key', ['payment_settings']);

  const payConfig = settingsRows?.[0]?.value || {};
  if (payConfig.disable_online_payments || payConfig.status === 'down') {
    throw new Error(payConfig.notice || 'Les paiements Mobile Money sont temporairement en maintenance.');
  }

  const savedQuote = await saveQuote(supabase, {
    buyerId: user.id,
    quote,
    deliveryAddress,
  });
  await markQuoteUsed(supabase, savedQuote.id, 'online');

  const metaItems = savedQuote.items;
  const totalAmount = Number(savedQuote.total_amount);

  const { data: escrow, error: escrowErr } = await supabase
    .from('escrow_transactions')
    .insert({
      order_id: null,
      buyer_id: user.id,
      seller_id: metaItems[0].seller_id,
      total_amount: totalAmount,
      seller_amount: metaItems.reduce((s, i) => s + Number(i.seller_amount || 0), 0),
      delivery_fee: metaItems.reduce((s, i) => s + Number(i.delivery_fee || 0), 0),
      platform_fee: metaItems.reduce((s, i) => s + Number(i.platform_fee || 0), 0),
      status: 'pending',
      payment_method: 'mobile_money',
      order_metadata: {
        items: metaItems,
        delivery_address: metaItems[0].delivery_address,
        delivery_mode: metaItems[0].delivery_mode,
        quote_id: savedQuote.id,
        source: 'whatsapp_bot',
      },
    })
    .select('id')
    .single();

  if (escrowErr || !escrow) {
    throw new Error(escrowErr?.message || 'Impossible d’enregistrer la transaction.');
  }

  const baseUrl = String(ENV.SITE_URL || 'https://daloamarket.com').replace(/\/$/, '');
  const returnUrl = `${baseUrl}/payment/success?transactionId=${escrow.id}&type=order`;
  const webhookUrl = ENV.PUBLIC_API_URL
    ? `${ENV.PUBLIC_API_URL}/payment-webhook`
    : `https://${host || 'api.daloamarket.com'}/payment-webhook`;

  const cleanPhone = normalizePaymentPhone(user.phone);
  const customerName = (user.full_name || 'Client DaloaMarket').trim();
  const activeProvider = payConfig.provider || ENV.PAYMENT_PROVIDER || 'moneyfusion';

  let token = '';
  let paymentUrl = '';

  if (activeProvider === 'saspay') {
    const email = user.email || `client_${String(user.id).slice(0, 8)}@daloamarket.com`;
    const saspayRes = await createCheckoutSession({
      amount: Math.round(totalAmount),
      description: 'Commande DaloaMarket (WhatsApp)',
      customerEmail: email,
      customerName,
      customerPhone: `+225${cleanPhone}`,
      returnUrl,
      metadata: { userId: user.id, transactionId: escrow.id, type: 'order', source: 'whatsapp_bot' },
    });
    if (!saspayRes.ok || !saspayRes.checkout_url) {
      throw new Error(saspayRes.data?.message || 'Erreur passerelle SasPay.');
    }
    token = saspayRes.id;
    paymentUrl = saspayRes.checkout_url;
  } else {
    const fusionRes = await createPaymentSession({
      totalPrice: Math.round(totalAmount),
      article: [{ 'Commande DaloaMarket': Math.round(totalAmount) }],
      personal_Info: [{ userId: user.id, transactionId: escrow.id, type: 'order', source: 'whatsapp_bot' }],
      numeroSend: cleanPhone,
      nomclient: customerName,
      return_url: returnUrl,
      webhook_url: webhookUrl,
    });
    if (!fusionRes.ok || !fusionRes.data || fusionRes.data.statut === false) {
      throw new Error(fusionRes.data?.message || 'Erreur passerelle MoneyFusion.');
    }
    token = fusionRes.data.token || '';
    paymentUrl = fusionRes.data.url
      || `https://payin.moneyfusion.net/payment/${token}/${Math.round(totalAmount)}/${encodeURIComponent(customerName)}`;
  }

  await supabase
    .from('escrow_transactions')
    .update({
      payment_reference: token,
      order_metadata: {
        items: metaItems,
        delivery_address: metaItems[0].delivery_address,
        delivery_mode: metaItems[0].delivery_mode,
        quote_id: savedQuote.id,
        source: 'whatsapp_bot',
        checkout_url: paymentUrl,
      },
    })
    .eq('id', escrow.id);

  return { paymentUrl, transactionId: escrow.id, totalAmount };
}

/**
 * Crée une commande en paiement à la livraison (COD) via la RPC dédiée.
 * @param {{ supabase: object, payload: object }} params
 * @returns {Promise<{ orderId: string, totalAmount: number, deliveryFee: number }>}
 */
async function createCodOrderForWhatsapp({ supabase, payload }) {
  const { data, error } = await supabase.rpc('whatsapp_create_cod_order', payload);
  if (error) {
    throw new Error(`Erreur création commande COD: ${error.message}`);
  }
  if (!data || data.success !== true) {
    throw new Error(data?.message || `Commande impossible (${data?.reason || 'erreur_inconnue'}).`);
  }
  return {
    orderId: data.order_id,
    totalAmount: Number(data.total_amount),
    deliveryFee: Number(data.delivery_fee || 0),
  };
}

module.exports = {
  createOnlinePaymentForWhatsapp,
  createCodOrderForWhatsapp,
};
