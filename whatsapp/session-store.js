/**
 * Persistance des sessions WhatsApp et déduplication des messages webhooks.
 */

const SESSION_TTL_MS = 30 * 60 * 1000;

/**
 * Enregistre un wa_message_id pour garantir un traitement unique (idempotence).
 * Retourne false si le message a déjà été traité (code PostgreSQL 23505).
 * @param {object} supabase
 * @param {{ messageId: string, phone: string }} params
 * @returns {Promise<boolean>}
 */
async function claimIncomingMessage(supabase, { messageId, phone }) {
  if (!messageId) return true;

  const { error } = await supabase
    .from('whatsapp_processed_messages')
    .insert({ wa_message_id: String(messageId), phone: String(phone || '') });

  if (!error) return true;
  if (error.code === '23505') return false;
  throw new Error(`Erreur idempotence WhatsApp: ${error.message}`);
}

/**
 * Charge la session active d'un numéro ou retourne une session neuve au menu.
 * @param {object} supabase
 * @param {string} phone
 * @returns {Promise<{ phone: string, user_id: string | null, state: string, draft: object }>}
 */
async function loadSession(supabase, phone) {
  const { data, error } = await supabase
    .from('whatsapp_sessions')
    .select('phone, user_id, state, draft, expires_at')
    .eq('phone', phone)
    .maybeSingle();

  if (error) {
    throw new Error(`Erreur lecture session WhatsApp: ${error.message}`);
  }

  if (!data) {
    return { phone, user_id: null, state: 'menu', draft: {} };
  }

  const isExpired = data.expires_at && new Date(data.expires_at).getTime() < Date.now();
  if (isExpired) {
    return { phone, user_id: data.user_id || null, state: 'menu', draft: {} };
  }

  return {
    phone: data.phone,
    user_id: data.user_id || null,
    state: data.state || 'menu',
    draft: data.draft && typeof data.draft === 'object' ? data.draft : {},
  };
}

/**
 * Sauvegarde l'état courant et prolonge la session de 30 minutes.
 * @param {object} supabase
 * @param {{ phone: string, userId?: string | null, state: string, draft?: object }} params
 */
async function saveSession(supabase, { phone, userId = null, state, draft = {} }) {
  const nowIso = new Date().toISOString();
  const expiresAtIso = new Date(Date.now() + SESSION_TTL_MS).toISOString();

  const { error } = await supabase
    .from('whatsapp_sessions')
    .upsert(
      {
        phone,
        user_id: userId || null,
        state: state || 'menu',
        draft,
        updated_at: nowIso,
        expires_at: expiresAtIso,
      },
      { onConflict: 'phone' },
    );

  if (error) {
    throw new Error(`Erreur sauvegarde session WhatsApp: ${error.message}`);
  }
}

/**
 * Réinitialise la session au menu principal.
 * @param {object} supabase
 * @param {{ phone: string, userId?: string | null }} params
 */
async function resetSession(supabase, { phone, userId = null }) {
  await saveSession(supabase, { phone, userId, state: 'menu', draft: {} });
}

module.exports = {
  SESSION_TTL_MS,
  claimIncomingMessage,
  loadSession,
  saveSession,
  resetSession,
};
