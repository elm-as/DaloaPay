# DaloaPay

Le serveur commun de DaloaMarket, DaloaDelivery et DaloaFood : paiements Mobile Money, reversements, prix de livraison et notifications.
Node.js et Express, hébergé sur Render, en ligne sur `api.daloamarket.com`.

## Rôle

```mermaid
sequenceDiagram
    participant C as Site ou app
    participant P as DaloaPay
    participant M as MoneyFusion
    participant B as Supabase
    C->>P: /create-payment
    P->>M: Demande de paiement
    M-->>P: /payment-webhook
    P->>M: Vérification du statut et du montant
    P->>B: Commande payée
    B->>P: Reversement après la remise
```

- Le montant est calculé ici à partir de la base, jamais repris de l'écran.
- Une confirmation reçue est toujours revérifiée auprès du prestataire, et ne compte qu'une fois.
- SasPay est prévu en secours (`PAYMENT_PROVIDER`).

## Adresses principales

| Adresse | Accès |
|---|---|
| `GET /health` | Public |
| `POST /quote` | Utilisateur connecté : prix d'une commande |
| `POST /create-payment` | Utilisateur connecté |
| `GET /check-payment` | Statut d'un paiement, nombre d'appels limité |
| `POST /payment-webhook`, `/saspay-webhook`, `/payout-webhook` | Prestataires de paiement |
| `POST /process-payouts` | Secret serveur ou utilisateur concerné |
| `POST /push/...` | Selon l'adresse : utilisateur, administrateur ou secret |
| `/admin/...` | Administrateurs |

## Lancer en local

```bash
npm install
cp .env.example .env     # puis remplir
npm start                # http://localhost:3000
npm test                 # tests des paiements, reversements et accès
```

Les tests n'appellent ni la vraie base ni le prestataire de paiement.

## Variables

Elles sont toutes décrites dans [.env.example](.env.example). `SUPABASE_SERVICE_ROLE_KEY` donne tous les droits sur la base : à garder uniquement dans les réglages de l'hébergeur, jamais dans git.

## Mise en ligne

Render déploie la branche `main`.

## Licence

Projet propriétaire d'ElmasCore. Tous droits réservés, 2025-2026.
Aucune copie, distribution ou réutilisation sans accord écrit. Voir [LICENSE](./LICENSE).
