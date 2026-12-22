const webpush = require('web-push');
const { ENV, getSupabaseAdminClient } = require('../config/env');
const { DEFAULT_PUSH_CONCURRENCY, runWithConcurrency } = require('./push-dispatch-batch');
const { hasTemplateVariables, renderPayloadForUser } = require('./push-template');
const {
  deduplicateBroadcastSubscriptions,
  fetchBroadcastProfilesMap,
  buildBroadcastDryRunPreview,
} = require('./push-broadcast-helpers');

const VAPID_CONFIGURED = Boolean(ENV.VAPID_PUBLIC_KEY && ENV.VAPID_PRIVATE_KEY);

if (VAPID_CONFIGURED) {
  try {
    webpush.setVapidDetails(ENV.VAPID_SUBJECT, ENV.VAPID_PUBLIC_KEY, ENV.VAPID_PRIVATE_KEY);
    console.log('[WebPush] VAPID configured successfully from env');
  } catch (vapidErr) {
    console.error('[WebPush] Error setting VAPID details:', vapidErr);
  }
} else {
  console.warn('[WebPush Warning] VAPID_PUBLIC_KEY or VAPID_PRIVATE_KEY is missing from environment variables.');
}

async function sendExpoPush(expoPushToken, payload) {
  try {
    if (!expoPushToken || !expoPushToken.startsWith('ExponentPushToken[')) {
      return { success: false, message: 'Format token Expo invalide' };
    }

    let chatPartnerId = payload.chatPartnerId || null;
    let listingId = payload.listingId || null;
    let orderId = payload.orderId || null;

    if (payload.url) {
      if (!chatPartnerId && payload.url.includes('/messages/')) {
        const parts = payload.url.split('/messages/')[1].split('/').filter(Boolean);
        if (parts.length >= 2) {
          listingId = listingId || parts[0];
          chatPartnerId = parts[1];
        } else if (parts.length === 1) {
          chatPartnerId = parts[0];
        }
      }

      if (!orderId) {
        if (payload.url.includes('/suivi/')) {
          orderId = payload.url.split('/suivi/')[1].split('/')[0] || null;
        } else if (payload.url.includes('/order/')) {
          orderId = payload.url.split('/order/')[1].split('/')[0] || null;
        }
      }
    }

    // Le message (body) passe en premier pour être visible immédiatement sans déplier la notification
    const bodyText = [payload.body, payload.subtitle].filter(Boolean).join('\n');

    const expoMessage = {
      to: expoPushToken,
      sound: 'default',
      title: payload.title,
      body: bodyText,
      richContent: payload.image ? { image: payload.image } : undefined,
      data: {
        url: payload.url || '/',
        tag: payload.tag,
        orderId,
        chatPartnerId,
        listingId,
        partnerName: payload.partnerName || null,
        partnerAvatar: payload.partnerAvatar || null,
        listingTitle: payload.listingTitle || null,
        listingPhoto: payload.listingPhoto || payload.image || null,
        listingPrice: payload.listingPrice || null,
      },
      priority: 'high',
      channelId: payload.channelId || 'default',
    };

    const res = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Accept-encoding': 'gzip, deflate',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(expoMessage),
    });

    const data = await res.json();
    const ticket = data?.data;
    if (ticket?.status === 'ok') {
      return { success: true };
    }

    if (ticket?.details?.error === 'DeviceNotRegistered') {
      try {
        const supabase = getSupabaseAdminClient();
        if (supabase) {
          await supabase
            .from('push_subscriptions')
            .update({ is_active: false })
            .eq('expo_push_token', expoPushToken);
          console.log(`[ExpoPush] Désactivation token expiré (DeviceNotRegistered): ${expoPushToken.slice(0, 30)}...`);
        }
      } catch (deactivateErr) {
        console.warn('[ExpoPush] Impossible de désactiver le token expiré:', deactivateErr.message);
      }
    }

    console.warn('[ExpoPush] Push send warning:', ticket?.message || data?.errors);
    return { success: false, error: ticket?.message || 'Erreur envoi push' };
  } catch (err) {
    console.error('[ExpoPush] Exception:', err.message);
    return { success: false, error: err.message };
  }
}

function toWebPayload(p) {
  if (typeof p === 'string') return p;
  const isChat = (p.tag || '').startsWith('chat-');
  const isCourse = (p.tag || '').startsWith('delivery-');
  const isOrder = (p.tag || '').startsWith('order-');
  return {
    title: p.title,
    body: [p.body, p.subtitle].filter(Boolean).join('\n'),
    url: p.url || '/',
    tag: p.tag || 'daloamarket-notification',
    renotify: true,
    image: p.image || null,
    icon: p.partnerAvatar || p.icon || '/web-app-manifest-192x192.png',
    badge: '/notification-badge.png',
    actions: isChat
      ? [{ action: 'open', title: '💬 Ouvrir le chat' }, { action: 'dismiss', title: 'Fermer' }]
      : isCourse
      ? [{ action: 'open', title: '🛵 Voir la course' }, { action: 'dismiss', title: 'Fermer' }]
      : isOrder
      ? [{ action: 'open', title: '📦 Voir la commande' }, { action: 'dismiss', title: 'Fermer' }]
      : [{ action: 'open', title: 'Ouvrir' }, { action: 'dismiss', title: 'Fermer' }],
    data: {
      url: p.url || '/',
      orderId: p.orderId || null,
      chatPartnerId: p.chatPartnerId || null,
    },
  };
}

/**
 * Sans « urgency: high », Android garde la notification en attente quand le
 * téléphone dort. Une course ouverte à tous n'intéresse plus personne après
 * quelques minutes : inutile de la livrer le lendemain.
 */
function webPushOptions(payload) {
  const tag = (typeof payload === 'object' && payload?.tag) || '';
  if (tag.startsWith('delivery-open-') || tag === 'delivery-test') return { urgency: 'high', TTL: 15 * 60 };
  if (/^(delivery-|chat-|order-)/.test(tag)) return { urgency: 'high', TTL: 24 * 60 * 60 };
  return { urgency: 'normal', TTL: 3 * 24 * 60 * 60 };
}

async function sendWebPush(subscription, payload) {
  try {
    const pushSubscription = {
      endpoint: subscription.endpoint,
      keys: {
        p256dh: subscription.keys_p256dh,
        auth: subscription.keys_auth,
      },
    };
    const stringPayload = JSON.stringify(toWebPayload(payload));
    await webpush.sendNotification(pushSubscription, stringPayload, webPushOptions(payload));
    return { success: true };
  } catch (err) {
    const status = err.statusCode || err.status;
    const body = err.body || err.message;
    console.error(`[WebPush] Error (${status}): ${body} (endpoint: ${subscription.endpoint?.slice(0, 50)}...)`);

    if (status === 401 || status === 403 || status === 404 || status === 410) {
      console.log(`[WebPush] Cleaning up invalid/stale subscription (${status})`);
      try {
        const supabase = getSupabaseAdminClient();
        if (supabase) {
          await supabase.from('push_subscriptions').delete().eq('endpoint', subscription.endpoint);
        }
      } catch (delErr) {
        console.error('[WebPush] Error deleting invalid subscription:', delErr);
      }
    }
    return { success: false, error: err.message, statusCode: status };
  }
}

async function dispatchPush(sub, payload) {
  if (sub.expo_push_token) {
    return sendExpoPush(sub.expo_push_token, payload);
  } else if (sub.endpoint) {
    // Sans clés VAPID, seul le web push est impossible : les apps (Expo) restent servies.
    if (!VAPID_CONFIGURED) return { success: false, message: 'Clés VAPID absentes' };
    return sendWebPush(sub, payload);
  }
  return { success: false, message: 'Aucun token valide' };
}

/**
 * @param {object} [options]
 * @param {'market'|'delivery'} [options.appType] Limite l'envoi aux abonnements
 *   de cette application. Sans ce filtre, une notification de course partait
 *   aussi dans l'app DaloaMarket d'un livreur (et inversement), avec un lien
 *   que l'autre application ne sait pas ouvrir.
 */
async function sendPushToUser(userId, payload, options = {}) {
  if (!userId) return { success: false, message: 'Identifiant utilisateur requis' };
  try {
    const supabase = getSupabaseAdminClient();
    if (!supabase) return { success: false, message: 'DB indisponible' };

    const { data: allSubs, error } = await supabase
      .from('push_subscriptions')
      .select('*')
      .eq('user_id', userId)
      .eq('is_active', true)
      .order('updated_at', { ascending: false });

    if (error) {
      console.error(`[Push] Erreur DB pour user ${userId}:`, error.message);
      return { success: false, error: error.message };
    }

    const subs = options.appType
      ? (allSubs || []).filter((sub) => (sub.app_type || 'market') === options.appType)
      : allSubs;

    if (!subs || subs.length === 0) {
      return { success: true, sent: 0, message: 'Aucun abonnement push trouvé pour cet utilisateur' };
    }

    const expoSubsByApp = new Map();
    for (const sub of subs) {
      if (sub.expo_push_token) {
        const appKey = sub.app_type || 'market';
        if (!expoSubsByApp.has(appKey)) {
          expoSubsByApp.set(appKey, sub);
        }
      }
    }

    const hasExpo = expoSubsByApp.size > 0;
    const uniqueSubs = Array.from(expoSubsByApp.values());

    const seenEndpoints = new Set();
    for (const sub of subs) {
      if (sub.endpoint && !seenEndpoints.has(sub.endpoint)) {
        seenEndpoints.add(sub.endpoint);
        const isMobileWeb = sub.user_agent && (sub.user_agent.includes('Android') || sub.user_agent.includes('Mobile'));
        if (hasExpo && isMobileWeb) {
          continue;
        }
        uniqueSubs.push(sub);
      }
    }

    let resolvedPayload = payload;
    if (hasTemplateVariables(payload)) {
      const { data: userProfile, error: userErr } = await supabase
        .from('users')
        .select('id, full_name, shop_name, shop_slug')
        .eq('id', userId)
        .maybeSingle();
      if (userErr) {
        console.warn(`[Push] Profil indisponible pour variables user ${userId}:`, userErr.message);
      }
      resolvedPayload = renderPayloadForUser(payload, userProfile || { id: userId });
    }

    const results = await runWithConcurrency(
      uniqueSubs,
      (sub) => dispatchPush(sub, resolvedPayload),
      DEFAULT_PUSH_CONCURRENCY
    );
    const sentCount = results.filter((r) => r.status === 'fulfilled' && r.value?.success).length;
    return { success: true, sent: sentCount, total: uniqueSubs.length };
  } catch (err) {
    console.error('[Push] sendPushToUser failed:', err);
    return { success: false, error: err.message };
  }
}

/**
 * @param {object} [options]
 * @param {'market'|'delivery'} [options.appType] Limite la diffusion aux
 *   abonnés d'une application.
 * @param {boolean} [options.dryRun] Retourne uniquement le comptage et 3 aperçus.
 */
async function broadcastPush(payload, options = {}) {
  try {
    const supabase = getSupabaseAdminClient();
    if (!supabase) return { success: false, message: 'DB indisponible' };

    let query = supabase
      .from('push_subscriptions')
      .select('*')
      .eq('is_active', true);
    if (options.appType) query = query.eq('app_type', options.appType);
    const { data: subs, error } = await query.order('updated_at', { ascending: false });

    if (error || !subs || subs.length === 0) {
      return options.dryRun
        ? { success: true, dryRun: true, recipientsCount: 0, devicesCount: 0, sent: 0, samples: [] }
        : { success: true, sent: 0, message: 'Aucun abonnement push actif trouvé' };
    }

    const uniqueSubs = deduplicateBroadcastSubscriptions(subs);
    const needsPersonalization = hasTemplateVariables(payload);

    let userMap = new Map();
    let activeSubs = uniqueSubs;
    if (needsPersonalization || options.dryRun) {
      const profiles = await fetchBroadcastProfilesMap(supabase, uniqueSubs);
      userMap = profiles.userMap;
      activeSubs = uniqueSubs.filter((s) => !profiles.excludedUserIds.has(s.user_id));
    }

    if (options.dryRun) {
      return buildBroadcastDryRunPreview(activeSubs, userMap, payload);
    }

    const results = await runWithConcurrency(
      activeSubs,
      (sub) => {
        const subPayload = needsPersonalization
          ? renderPayloadForUser(payload, userMap.get(sub.user_id) || { id: sub.user_id })
          : payload;
        return dispatchPush(sub, subPayload);
      },
      DEFAULT_PUSH_CONCURRENCY
    );
    const sentCount = results.filter((r) => r.status === 'fulfilled' && r.value?.success).length;
    return { success: true, sent: sentCount, total: activeSubs.length };
  } catch (err) {
    console.error('[Push] broadcastPush failed:', err);
    return { success: false, error: err.message };
  }
}

module.exports = {
  sendExpoPush,
  sendWebPush,
  dispatchPush,
  sendPushToUser,
  broadcastPush,
};
