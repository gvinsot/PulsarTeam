# Publier les vidéos d’un projet

Chaque board peut diffuser un catalogue sur une chaîne YouTube et un compte Instagram professionnel. Ouvre le board, puis **Campagnes vidéo**. Les membres peuvent lire le journal. Un administrateur du board règle les comptes et la cadence.

## Préparer le catalogue

1. Choisis un extrait dont le projet peut diffuser les images et le son. Exporte un MP4 vertical en H.264 et AAC.
2. Donne-lui un identifiant permanent. Garde le fichier vidéo immuable à cette adresse. Calcule son SHA-256 sur les octets du MP4.
3. Crée une page publique consacrée à l’extrait. Affiche le lecteur, une miniature stable, un titre descriptif et la description de la scène. Relie la page à la galerie et à la page du produit. Ajoute-la au sitemap. Pour les traductions, relie les variantes.
4. Héberge le catalogue, les pages et les MP4 sur la même origine HTTPS publique. Utilise des adresses directes et durables. Place les clips dans l’ordre de diffusion.
5. Vérifie tous les fichiers avec la commande ci-dessous, depuis le dossier `api/` avec les dépendances installées.

```sh
npm run social:check -- https://example.com/videos/catalog.json
```

Avant de livrer le site, ajoute `--local /chemin/du/site/public` pour vérifier les mêmes fichiers sur disque.

Le catalogue contient un tableau `clips`. Chaque entrée utilise ce format. Remplace l’empreinte par celle du fichier.

```json
{
  "clips": [{
    "id": "first-look",
    "title": "Première visite de la carte",
    "description": "La visite montre le passage souterrain et la sortie du tunnel.",
    "videoUrl": "https://example.com/videos/assets/first-look.mp4",
    "pageUrl": "https://example.com/videos/first-look/",
    "sha256": "86f450eb93b499ebd7fa4b81b5529704d8c2614fc9531e3b288955bc733f3291",
    "youtubeCategoryId": "20"
  }]
}
```

`youtubeCategoryId` est facultatif. La catégorie 20 désigne les jeux. PulsarTeam ajoute l’adresse de la page à la description. Utilise un titre de 100 caractères au plus et un MP4 de 96 Mio au plus. Le catalogue accepte 5 000 entrées et 2 Mo.

## Relier les comptes du board

**YouTube.** Sur Google Cloud, active YouTube Data API v3 pour le projet. Configure l’écran de consentement et crée un client OAuth de type **Application de bureau**. Pour un compte externe utilisé sur la durée, règle le statut de publication OAuth sur **In production**. En mode **Testing**, le jeton de ces permissions expire après sept jours. [Console Google](https://console.cloud.google.com/apis/credentials) · [Durée des autorisations Google](https://developers.google.com/identity/protocols/oauth2#expiration)

Télécharge le JSON du client dans un dossier privé hors du dépôt. Depuis la racine de PulsarTeam, lance la commande suivante avec tes chemins. Ouvre l’URL indiquée dans le profil Google du projet. Sélectionne la chaîne voulue et accorde les droits de mise en ligne et de lecture. Le script écrit le jeton dans le nouveau fichier indiqué.

```sh
node scripts/youtube-authorize.mjs "/chemin/prive/client.json" "/chemin/prive/youtube-refresh-token"
```

Dans **Campagnes vidéo → YouTube**, saisis le client ID, le client secret et le contenu du fichier de jeton. Enregistre d’abord la configuration désactivée. Vérifie le nom de chaîne affiché.

En production, PulsarTeam utilise le jeton de renouvellement tous les 30 jours, même si la campagne est en pause ou si le catalogue est vide. Google peut expirer un jeton inutilisé depuis six mois. Pour arrêter ces contrôles, déconnecte le compte du board. [Durée des autorisations Google](https://developers.google.com/identity/protocols/oauth2#expiration)

**Instagram.** Utilise un compte Business ou Creator. Dans l’application Meta, configure **Instagram API with Instagram Login**, ajoute ton compte professionnel et accorde `instagram_business_basic` et `instagram_business_content_publish`. Dans le tableau de bord de l’application, génère un jeton longue durée pour ce compte. Saisis-le dans **Campagnes vidéo → Instagram**. Enregistre et vérifie le nom du compte. PulsarTeam renouvelle le jeton, même lorsque la diffusion est en pause. Une révocation demande un nouveau consentement. [Configuration Meta](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/business-login/) · [Publication de Reels](https://developers.facebook.com/documentation/instagram-platform/content-publishing/)

Les identifiants sont chiffrés en base. Utilise les champs prévus dans PulsarTeam. Un projet peut employer ses propres comptes et ses propres clients OAuth.

## Lancer la diffusion

1. En QA, règle l’URL du catalogue et active les deux canaux en aperçu. Le service vérifie le prochain MP4 et son empreinte. Le statut **Aperçu** confirme la lecture. L’outil `social:check` vérifie le catalogue entier.
2. En production, ouvre le board du projet. Règle la cadence de chaque réseau en heures et indique, pour chacun, les identifiants des clips déjà publiés. Le premier clip est éligible dès l’activation. Le suivant attend un intervalle entier après la confirmation du précédent.
3. Active les réseaux. Après le premier passage, vérifie l’identifiant distant et le statut des deux canaux dans le journal.
4. Ajoute les nouveaux extraits au catalogue. Une fois le stock diffusé, le service vérifie le catalogue chaque heure. Il reprend automatiquement à l’arrivée d’un nouvel extrait.
5. Si le journal demande une vérification, consulte la plateforme. Confirme le clip déjà publié, ou autorise une nouvelle tentative après avoir vérifié son absence. Si le jeton est révoqué, reconnecte le même compte.

Pour chaque déploiement, fixe explicitement `APP_ENVIRONMENT` dans PulsarCD. Utilise `qa` en QA et `prod` sur le service qui publie. Une valeur vide permet l’aperçu. Les comptes, la cadence et les reçus sont propres à l’environnement. Garde PostgreSQL et la clé `ENCRYPTION_KEY` dans les sauvegardes du service.

## Appliquer la méthode à Matter World

Utilise le projet **MatterWorld**, board **Communication**. L’adresse du catalogue après promotion du site est `https://matter-world.com/videos/catalog.json`. Le miroir QA est `https://qa.matter-world.com/videos/catalog.json`. Une cadence de 48 heures par réseau utilise le premier lot de 14 clips sur quatre semaines, si tous sont inédits.

Dans le journal initial d’Instagram, inscris `12-vache` parmi les clips déjà diffusés. La carte de publication du board confirme le Reel. Elle indique un échec de mise en ligne pour le même clip sur YouTube.

Pour préparer le lot suivant, utilise les captures de `game/media/social/` dans le dépôt MatterWorld. Ajoute les textes français et anglais dans `website/videos.toml`. Lance `python -I website/tools/build_videos.py --prepare <id>` puis `python -I website/tools/build_videos.py --check` et `python -I website/tests/check_site.py`. Le déploiement du site rend les nouveaux clips disponibles aux deux réseaux.

## Planifier les prochains clips et guides

Copie [le profil éditorial MatterWorld](examples/matterworld-campaign.json) pour un nouveau projet. Remplace les identifiants du projet et du board, le dépôt, le titre et les instructions de capture. Choisis une colonne dont l’entrée déclenche l’agent éditorial. Cet agent a besoin du dépôt et des outils de production de médias du projet.

Depuis la racine de PulsarTeam, indique l’origine HTTPS de l’instance dans `PULSARTEAM_URL` et fournis la clé de gestion dans `PULSARTEAM_MANAGEMENT_KEY` via ton gestionnaire de secrets. Vérifie le plan, puis installe la règle.

```sh
node api/scripts/schedule-video-content.mjs --dry-run docs/examples/matterworld-campaign.json
node api/scripts/schedule-video-content.mjs docs/examples/matterworld-campaign.json
```

La première mission démarre sept jours après la création de la règle. Une mission en cours suspend la suivante. Relance la commande pour appliquer un nouveau profil à la règle existante. Le profil MatterWorld demande quatre extraits par semaine. L’utilisateur déclenche la promotion du site en production.

La même mission traite une question de joueur en français et en anglais. Fais ce travail même si le poste de capture est indisponible.

1. Consulte les guides existants et les changements de la preview. Vérifie la réponse dans le jeu, sa documentation ou ses tests. Note la source sur la carte du board.
2. Si tu peux améliorer la réponse, modifie `website/guides/<slug>.toml` ou crée un guide sur un sujet distinct. Explique les étapes et le résultat attendu. Si les guides répondent déjà à la question, consigne ce constat sur la carte.
3. Depuis le dépôt MatterWorld, lance `python -I website/tools/build_guides.py`, puis `python -I website/tools/build_guides.py --check` et `python -I website/tests/check_site.py`.
4. Contrôle les deux versions du guide, leurs liens depuis `/guides/` et `/en/guides/`, et l’extrait à l’accueil dans chaque langue. Enregistre les deux URL de QA sur la carte.
