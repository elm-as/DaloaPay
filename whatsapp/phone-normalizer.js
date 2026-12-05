/**
 * Normalisation et validation des numéros de téléphone ivoiriens pour WhatsApp.
 */

const IVORIAN_LOCAL_RE = /^(01|05|07)\d{8}$/;

/**
 * Nettoie une chaîne et conserve uniquement les chiffres.
 * @param {string} raw
 * @returns {string}
 */
function stripNonDigits(raw) {
  return String(raw || '').replace(/\D+/g, '');
}

/**
 * Convertit un numéro vers le format local ivoirien à 10 chiffres (ex: 0701020304).
 * Retourne une chaîne vide si le format ne correspond pas à un numéro CI exploitable.
 * @param {string} raw
 * @returns {string}
 */
function toLocalIvorianPhone(raw) {
  const digits = stripNonDigits(raw);
  if (!digits) return '';

  let local = digits;
  if (digits.startsWith('00225') && digits.length === 15) {
    local = digits.slice(5);
  } else if (digits.startsWith('225') && digits.length === 13) {
    local = digits.slice(3);
  } else if (digits.startsWith('225') && digits.length === 11) {
    // Ancien format 8 chiffres préfixé par 225 : non convertible sans opérateur
    return '';
  }

  return IVORIAN_LOCAL_RE.test(local) ? local : '';
}

/**
 * Normalise un numéro au format canonique WhatsApp/Meta sans '+' (ex: 2250701020304).
 * @param {string} raw
 * @returns {string}
 */
function normalizeWhatsappPhone(raw) {
  const local = toLocalIvorianPhone(raw);
  if (local) return `225${local}`;

  const digits = stripNonDigits(raw);
  if (digits.startsWith('00')) return digits.slice(2);
  return digits;
}

/**
 * Indique si le numéro fourni est un mobile ivoirien valide à 10 chiffres (01, 05 ou 07).
 * @param {string} raw
 * @returns {boolean}
 */
function isValidIvorianPhone(raw) {
  return Boolean(toLocalIvorianPhone(raw));
}

/**
 * Génère les variantes possibles d'un numéro pour retrouver un utilisateur en base.
 * @param {string} raw
 * @returns {string[]}
 */
function buildPhoneLookupCandidates(raw) {
  const candidates = new Set();
  const trimmed = String(raw || '').trim();
  if (trimmed) candidates.add(trimmed);

  const canonical = normalizeWhatsappPhone(raw);
  const local = toLocalIvorianPhone(raw);

  if (canonical) {
    candidates.add(canonical);
    candidates.add(`+${canonical}`);
    candidates.add(`00${canonical}`);
  }
  if (local) {
    candidates.add(local);
    candidates.add(`+225${local}`);
    candidates.add(`225${local}`);
    candidates.add(`00225${local}`);
  }

  return Array.from(candidates);
}

module.exports = {
  normalizeWhatsappPhone,
  toLocalIvorianPhone,
  isValidIvorianPhone,
  buildPhoneLookupCandidates,
};
