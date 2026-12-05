/**
 * Résolution et création automatique de comptes DaloaMarket par numéro WhatsApp.
 */

const crypto = require('crypto');
const {
  buildPhoneLookupCandidates,
  normalizeWhatsappPhone,
  toLocalIvorianPhone,
} = require('./phone-normalizer');

/**
 * Recherche un utilisateur actif correspondant au numéro WhatsApp.
 * @param {object} supabase
 * @param {string} phone
 * @returns {Promise<object | null>}
 */
async function findAccountByWhatsappPhone(supabase, phone) {
  const candidates = buildPhoneLookupCandidates(phone);
  if (candidates.length === 0) return null;

  const { data, error } = await supabase
    .from('users')
    .select('id, full_name, phone, district, email, banned, cod_blocked_until')
    .in('phone', candidates)
    .is('deleted_at', null)
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new Error(`Erreur recherche compte WhatsApp: ${error.message}`);
  }
  return data || null;
}

/**
 * Normalise un nom de quartier en s'appuyant sur daloa_districts si connu.
 * @param {object} supabase
 * @param {string} rawDistrict
 * @returns {Promise<string>}
 */
async function resolveDistrictName(supabase, rawDistrict) {
  const clean = String(rawDistrict || '').trim();
  if (!clean) return 'Centre-ville';

  const { data: districts, error } = await supabase
    .from('daloa_districts')
    .select('name');

  if (error || !Array.isArray(districts)) return clean;

  const lower = clean.toLowerCase();
  const exact = districts.find((d) => String(d.name || '').toLowerCase() === lower);
  if (exact) return exact.name;

  const prefix = districts.find((d) => String(d.name || '').toLowerCase().startsWith(lower));
  if (prefix) return prefix.name;

  return clean;
}

/**
 * Crée un compte Supabase Auth + met à jour public.users pour un client WhatsApp.
 * @param {object} supabase
 * @param {{ phone: string, fullName: string, district: string }} params
 * @returns {Promise<object>}
 */
async function createWhatsappAccount(supabase, { phone, fullName, district }) {
  const canonical = normalizeWhatsappPhone(phone);
  const localPhone = toLocalIvorianPhone(phone) || canonical;
  const cleanName = String(fullName || '').trim();
  const resolvedDistrict = await resolveDistrictName(supabase, district);

  if (cleanName.length < 2) {
    throw new Error('Le nom complet doit contenir au moins 2 caractères.');
  }

  const email = `wa_${canonical}@users.daloamarket.com`;
  const password = crypto.randomBytes(24).toString('hex');

  const { data: created, error: authError } = await supabase.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: {
      full_name: cleanName,
      phone: localPhone,
      district: resolvedDistrict,
      source: 'whatsapp_bot',
    },
  });

  if (authError || !created?.user?.id) {
    throw new Error(authError?.message || 'Impossible de créer le compte Auth.');
  }

  const userId = created.user.id;
  const profilePatch = {
    full_name: cleanName,
    phone: localPhone,
    district: resolvedDistrict,
  };

  // Le trigger handle_new_user crée déjà la ligne public.users → on met à jour d'abord.
  const { data: updated, error: updateErr } = await supabase
    .from('users')
    .update(profilePatch)
    .eq('id', userId)
    .select('id, full_name, phone, district, email, banned, cod_blocked_until')
    .maybeSingle();

  if (updateErr) {
    throw new Error(`Erreur mise à jour profil utilisateur: ${updateErr.message}`);
  }
  if (updated) return updated;

  // Fallback si le trigger n'a pas encore inséré la ligne dans l'environnement cible.
  const { data: inserted, error: insertErr } = await supabase
    .from('users')
    .insert({ id: userId, email, ...profilePatch })
    .select('id, full_name, phone, district, email, banned, cod_blocked_until')
    .single();

  if (insertErr) {
    throw new Error(`Erreur création profil utilisateur: ${insertErr.message}`);
  }
  return inserted;
}

module.exports = {
  findAccountByWhatsappPhone,
  resolveDistrictName,
  createWhatsappAccount,
};
