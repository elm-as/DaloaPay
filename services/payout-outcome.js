/**
 * Lecture de la réponse MoneyFusion à une demande de virement.
 *
 * Règle : un virement ne repasse en `failed` (donc relançable) que si l'on est
 * certain que rien n'est parti. Au moindre doute il reste `processing`, avec une
 * note pour l'administration : relancer à l'aveugle paierait deux fois.
 */

/** MoneyFusion répond parfois `statut: true` alors que le solde est insuffisant. */
const REFUSED_MESSAGE = /sup[ée]rieur [àa] votre solde|solde insuffisant/i;

/**
 * @param {{ statut?: boolean, tokenPay?: string, message?: string, uncertain?: boolean }} result
 * @returns {{ update: object, report: object }} colonnes à écrire et ligne du compte rendu
 */
function classifyMoneyFusionWithdraw(result) {
  const message = result?.message || '';

  if (result?.statut === true && result.tokenPay) {
    return {
      update: { provider_token: result.tokenPay },
      report: { status: 'processing', token: result.tokenPay },
    };
  }

  if (REFUSED_MESSAGE.test(message)) {
    return {
      update: { status: 'failed', failure_reason: `Solde MoneyFusion insuffisant (${message})` },
      report: { status: 'failed', reason: message },
    };
  }

  if (result?.statut === true || result?.uncertain) {
    const why = result.statut === true ? 'Accepté sans tokenPay' : 'Réponse incertaine';
    return {
      update: {
        failure_reason: `${why} : vérifier auprès de MoneyFusion avant toute relance (${message || 'pas de message'})`,
      },
      report: { status: 'processing', token: null, warning: 'needs_manual_check', message },
    };
  }

  return {
    update: { status: 'failed', failure_reason: message || 'Erreur API MoneyFusion' },
    report: { status: 'failed', reason: message },
  };
}

module.exports = { classifyMoneyFusionWithdraw };
