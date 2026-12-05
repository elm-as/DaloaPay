/**
 * Recherche d'annonces actives pour le parcours de commande WhatsApp.
 */

const { formatFcfa } = require('./catalog-options');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_ID_RE = /^[0-9a-f]{8}$/i;

function extractListingRef(rawText) {
  const clean = String(rawText || '').trim();
  const urlMatch = clean.match(/\/(?:l|listings)\/([0-9a-f-]{8,36})/i);
  if (urlMatch) return urlMatch[1];
  if (UUID_RE.test(clean) || SHORT_ID_RE.test(clean)) return clean;
  return null;
}

/**
 * Recherche des annonces actives en stock par lien, code court ou mot-clé.
 * @param {object} supabase
 * @param {string} query
 * @returns {Promise<Array<object>>}
 */
async function searchActiveListings(supabase, query) {
  const ref = extractListingRef(query);
  if (ref) {
    const req = supabase
      .from('listings')
      .select('id, user_id, title, price, category, district, stock, status, variants');

    const { data, error } = UUID_RE.test(ref)
      ? await req.eq('id', ref).eq('status', 'active').limit(1)
      : await req.ilike('id', `${ref}%`).eq('status', 'active').limit(1);

    if (error) throw new Error(`Erreur recherche article: ${error.message}`);
    return (data || []).filter((item) => Number(item.stock) > 0);
  }

  const safeQuery = String(query || '').trim().replace(/[%_,()]/g, ' ');
  if (safeQuery.length < 2) return [];

  const { data, error } = await supabase
    .from('listings')
    .select('id, user_id, title, price, category, district, stock, status, variants')
    .eq('status', 'active')
    .gt('stock', 0)
    .or(`title.ilike.%${safeQuery}%,description.ilike.%${safeQuery}%`)
    .order('created_at', { ascending: false })
    .limit(5);

  if (error) throw new Error(`Erreur recherche catalogue: ${error.message}`);
  return data || [];
}

/** Retourne les déclinaisons actives en stock d'une annonce. */
function getActiveVariants(listing) {
  const list = Array.isArray(listing?.variants) ? listing.variants : [];
  return list.filter((v) => v && v.active !== false && Number(v.stock) > 0);
}

/** Formate la liste interactive des résultats de recherche. */
function buildListingSelectionReply(results) {
  const lines = results.map((item, idx) => `${idx + 1} - ${item.title} (${formatFcfa(item.price)})`);
  return {
    state: 'order_pick_listing',
    draft: { searchResults: results },
    reply: {
      text: ['🔎 *Articles trouvés :*', 'Répondez par le numéro de votre choix :', '', ...lines].join('\n'),
      list: {
        buttonText: 'Choisir article',
        sectionTitle: 'Résultats DaloaMarket',
        rows: results.map((item, idx) => ({
          id: String(idx + 1),
          title: `${idx + 1} - ${item.title}`.slice(0, 24),
          description: `${formatFcfa(item.price)} • ${item.district || 'Daloa'}`.slice(0, 72),
        })),
      },
    },
  };
}

module.exports = {
  searchActiveListings,
  getActiveVariants,
  buildListingSelectionReply,
};
