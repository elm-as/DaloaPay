/**
 * Options fixes et gabarits de messages du parcours guidé DaloaMarket.
 * Aligné sur src/lib/categoryCatalog.ts et ListingDetailsSection.tsx.
 */

const { normalizeWhatsappPhone } = require('./phone-normalizer');

const LISTING_CATEGORIES = [
  { key: '1', id: 'electronics', label: 'Électronique & High-tech' },
  { key: '2', id: 'fashion', label: 'Mode & Accessoires' },
  { key: '3', id: 'beauty', label: 'Beauté & Cosmétiques' },
  { key: '4', id: 'home', label: 'Maison & Jardin' },
  { key: '5', id: 'vehicles', label: 'Auto & Moto' },
  { key: '6', id: 'sports', label: 'Sports & Loisirs' },
  { key: '7', id: 'books', label: 'Livres & Culture' },
  { key: '8', id: 'food', label: 'Alimentaire & Produits locaux' },
  { key: '9', id: 'digital', label: 'Produit numérique (PDF / Formation)' },
];

const LISTING_CONDITIONS = [
  { key: '1', id: 'new', label: 'Neuf' },
  { key: '2', id: 'like_new', label: 'Comme neuf' },
  { key: '3', id: 'good', label: 'Bon état' },
  { key: '4', id: 'used', label: 'Occasion' },
];

const INFO_TOPICS = {
  '1': {
    title: 'Comment commander ?',
    body: [
      '1️⃣ Choisissez *1 - Passer commande* depuis le menu.',
      '2️⃣ Envoyez le lien de l’article ou un mot-clé (ex: iPhone, robe).',
      '3️⃣ Choisissez la livraison ou le retrait en boutique.',
      '4️⃣ Réglez par Mobile Money (lien sécurisé) ou à la livraison (COD).',
    ].join('\n'),
  },
  '2': {
    title: 'Comment vendre ?',
    body: [
      '1️⃣ Choisissez *2 - Publier une annonce* depuis le menu.',
      '2️⃣ Si vous n’avez pas de compte, on le crée gratuitement avec votre numéro.',
      '3️⃣ Indiquez le titre, le prix, la catégorie, l’état, le quartier et vos photos.',
      '4️⃣ Votre annonce passe en ligne immédiatement avec un lien à partager !',
    ].join('\n'),
  },
  '3': {
    title: 'Frais de livraison à Daloa',
    body: [
      '🛵 Livraison locale à Daloa à partir de *500 FCFA* (jusqu’à 1,5 km, puis 85 FCFA/km arrondi aux 50 FCFA).',
      '📍 Partagez votre position WhatsApp pendant la commande pour obtenir le tarif exact.',
    ].join('\n'),
  },
  '4': {
    title: 'Site & Application',
    body: 'Retrouvez tout le catalogue DaloaMarket en ligne et sur mobile :',
  },
};

/**
 * Formate un montant entier en FCFA.
 * @param {number} amount
 * @returns {string}
 */
function formatFcfa(amount) {
  const n = Math.round(Number(amount) || 0);
  return `${String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} FCFA`;
}

/**
 * Résout une catégorie choisie par numéro (1..9), id ou début de libellé.
 * @param {string} input
 * @returns {{ key: string, id: string, label: string } | null}
 */
function resolveCategoryChoice(input) {
  const clean = String(input || '').trim().toLowerCase();
  if (!clean) return null;
  return (
    LISTING_CATEGORIES.find(
      (cat) =>
        cat.key === clean ||
        cat.id === clean ||
        `cat_${cat.id}` === clean ||
        cat.label.toLowerCase().startsWith(clean),
    ) || null
  );
}

/**
 * Résout l'état d'un article par numéro (1..4), id ou libellé.
 * @param {string} input
 * @returns {{ key: string, id: string, label: string } | null}
 */
function resolveConditionChoice(input) {
  const clean = String(input || '').trim().toLowerCase();
  if (!clean) return null;
  return (
    LISTING_CONDITIONS.find(
      (cond) =>
        cond.key === clean ||
        cond.id === clean ||
        `cond_${cond.id}` === clean ||
        cond.label.toLowerCase() === clean,
    ) || null
  );
}

/**
 * Construit le menu principal officiel du bot.
 * @param {string} siteUrl
 * @returns {{ text: string, list: object }}
 */
function buildMainMenuReply(siteUrl) {
  const cleanSite = String(siteUrl || 'https://daloamarket.com').replace(/\/$/, '');
  const text = [
    'Bienvenue sur *DaloaMarket* 👋',
    `🌐 ${cleanSite}`,
    '',
    'Que voulez-vous faire ?',
    '1 - Passer commande',
    '2 - Publier une annonce',
    '3 - S\'informer',
    '4 - Parler à un agent',
    '',
    'Répondez par *1*, *2*, *3* ou *4* (tapez *MENU* à tout moment pour revenir ici).',
  ].join('\n');

  return {
    text,
    list: {
      buttonText: 'Choisir une action',
      sectionTitle: 'Services DaloaMarket',
      rows: [
        { id: '1', title: '1 - Passer commande', description: 'Acheter un article ou payer en ligne' },
        { id: '2', title: '2 - Publier une annonce', description: 'Vendre un produit depuis WhatsApp' },
        { id: '3', title: '3 - S\'informer', description: 'Tarifs, livraison et fonctionnement' },
        { id: '4', title: '4 - Parler à un agent', description: 'Contacter le support DaloaMarket' },
      ],
    },
  };
}

/**
 * Construit le sous-menu d'information (option 3).
 * @returns {{ text: string, list: object }}
 */
function buildInfoMenuReply() {
  return {
    text: [
      'ℹ️ *Informations DaloaMarket*',
      '',
      '1 - Comment commander ?',
      '2 - Comment vendre ?',
      '3 - Frais de livraison',
      '4 - Lien du site & app',
      '0 - Retour au menu principal',
    ].join('\n'),
    list: {
      buttonText: 'Choisir un sujet',
      sectionTitle: 'Aide & Informations',
      rows: [
        { id: '1', title: '1 - Comment commander', description: 'Mobile Money ou paiement à la livraison' },
        { id: '2', title: '2 - Comment vendre', description: 'Publier gratuitement depuis WhatsApp' },
        { id: '3', title: '3 - Frais de livraison', description: 'Tarifs locaux à Daloa' },
        { id: '4', title: '4 - Site & Application', description: 'Accéder à daloamarket.com' },
      ],
    },
  };
}

/**
 * Construit la réponse de mise en relation avec un agent humain (option 4).
 * @param {string} supportPhone
 * @param {string} siteUrl
 * @returns {{ text: string }}
 */
function buildSupportReply(supportPhone, siteUrl) {
  const normalized = normalizeWhatsappPhone(supportPhone);
  const cleanSite = String(siteUrl || 'https://daloamarket.com').replace(/\/$/, '');
  const link = normalized ? `https://wa.me/${normalized}` : `${cleanSite}/help`;

  return {
    text: [
      '💬 *Parler à un agent DaloaMarket*',
      '',
      `Écrivez directement à notre équipe support ici :\n${link}`,
      '',
      'Tapez *MENU* pour revenir à l’assistant automatique.',
    ].join('\n'),
  };
}

/** Construit le message de choix de catégorie (étape 3/8). */
function buildCategoryPrompt() {
  const lines = LISTING_CATEGORIES.map((c) => `${c.key} - ${c.label}`);
  return {
    text: ['📂 *Étape 3/8 — Catégorie*', 'Choisissez la catégorie de l’article :', '', ...lines].join('\n'),
    list: {
      buttonText: 'Choisir catégorie',
      sectionTitle: 'Catégories DaloaMarket',
      rows: LISTING_CATEGORIES.map((c) => ({ id: c.key, title: `${c.key} - ${c.label}` })),
    },
  };
}

/** Construit le message de choix d'état (étape 4/8). */
function buildConditionPrompt() {
  const lines = LISTING_CONDITIONS.map((c) => `${c.key} - ${c.label}`);
  return {
    text: ['🏷️ *Étape 4/8 — État de l’article*', 'Dans quel état est votre article ?', '', ...lines].join('\n'),
  };
}

module.exports = {
  LISTING_CATEGORIES,
  LISTING_CONDITIONS,
  INFO_TOPICS,
  formatFcfa,
  resolveCategoryChoice,
  resolveConditionChoice,
  buildMainMenuReply,
  buildInfoMenuReply,
  buildSupportReply,
  buildCategoryPrompt,
  buildConditionPrompt,
};
