/**
 * « Offrir » : infos du destinataire envoyées avec un paiement de commande.
 * Renvoie null si ce n'est pas un cadeau, ou { error } si les infos sont invalides.
 */
function parseGift(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.recipient_name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  let digits = String(raw.recipient_phone || '').replace(/\D/g, '');
  if (digits.startsWith('225') && digits.length === 13) digits = digits.slice(3);
  const message = String(raw.message || '').replace(/\s+/g, ' ').trim().slice(0, 200);

  if (name.length < 2) return { error: 'Indiquez le prénom de la personne qui reçoit le cadeau.' };
  // Numéros ivoiriens à 10 chiffres (01, 05, 07, 21, 25, 27…).
  if (!/^0\d{9}$/.test(digits)) return { error: 'Le numéro du destinataire doit avoir 10 chiffres, par exemple 07 07 12 34 56.' };

  return { recipient_name: name, recipient_phone: digits, message: message || null };
}

module.exports = { parseGift };
