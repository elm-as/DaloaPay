# Guide d'activation — Bot WhatsApp DaloaMarket (0 €/mois)

Ce guide explique comment mettre en service le bot WhatsApp sur ton serveur Render existant (`api.daloamarket.com`).

---

## 1. Appliquer la migration SQL Supabase
Exécute le fichier [`20261202_whatsapp_bot.sql`](../../../supabase/migrations/20261202_whatsapp_bot.sql) dans **Supabase Dashboard → SQL Editor** (ou via `supabase db push`).
Il crée :
- `public.whatsapp_sessions` (état guidé par numéro, TTL 30 min)
- `public.whatsapp_processed_messages` (anti-doublon webhook)
- `public.whatsapp_create_cod_order` (création de commande COD sécurisée côté `service_role`)

---

## 2. Tester immédiatement sans compte Meta (Simulateur Admin)
Une route `POST /whatsapp/simulate` protégée par `ADMIN_SECRET` permet de tester tous les parcours en direct :

```powershell
$headers = @{ "x-admin-secret" = "TON_ADMIN_SECRET"; "Content-Type" = "application/json" }
Invoke-RestMethod -Uri "https://api.daloamarket.com/whatsapp/simulate" -Method Post -Headers $headers -Body '{"from":"2250701020304","text":"MENU"}'
```

---

## 3. Créer l'application Meta WhatsApp Cloud API (Gratuit)
1. Prépare une **carte SIM dédiée** (qui n'est pas connectée à WhatsApp Messenger/Business sur téléphone).
2. Va sur **developers.facebook.com** → *Mes applications* → *Créer une application* → type **Business**.
3. Ajoute le produit **WhatsApp** → *Démarrage rapide*.
4. Dans **API Setup** :
   - Ajoute ton numéro dédié et valide-le par SMS/appel.
   - Copie le **Phone Number ID** (`WHATSAPP_PHONE_NUMBER_ID`).
   - Génère un **Permanent Access Token** via *Paramètres de l'entreprise → Utilisateurs système* avec la permission `whatsapp_business_messaging` (`WHATSAPP_ACCESS_TOKEN`).
5. Dans **Paramètres de l'app → Général**, copie la **Clé secrète de l'app** (`WHATSAPP_APP_SECRET`).

---

## 4. Variables d'environnement à ajouter sur Render
Dans ton service `daloapay` sur Render :

- `WHATSAPP_VERIFY_TOKEN` : mot de passe aléatoire de ton choix (ex. généré avec `openssl rand -hex 24`)
- `WHATSAPP_ACCESS_TOKEN` : Permanent Access Token Meta
- `WHATSAPP_PHONE_NUMBER_ID` : ID du numéro WhatsApp Business
- `WHATSAPP_APP_SECRET` : App Secret Meta (indispensable pour vérifier `X-Hub-Signature-256`)
- `WHATSAPP_API_VERSION` : `v21.0`
- `WHATSAPP_SUPPORT_PHONE` : numéro support au format `22507XXXXXXXX` (pour l'option `4 - Parler à un agent`)

---

## 5. Brancher le Webhook chez Meta
Dans **Meta Developers → WhatsApp → Configuration → Webhook** :
- **URL de rappel** : `https://api.daloamarket.com/whatsapp/webhook`
- **Jeton de vérification** : la même valeur que `WHATSAPP_VERIFY_TOKEN`
- Clique sur **Vérifier et enregistrer**, puis abonne-toi au champ **`messages`**.
