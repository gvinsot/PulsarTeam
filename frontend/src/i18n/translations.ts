export type Lang = 'en' | 'fr';

const translations = {
  'voice.checking': { en: 'Checking voice services…', fr: 'Vérification des services vocaux…' },
  'voice.unavailable': {
    en: 'Voice is unavailable: the speech services cannot be reached.',
    fr: 'La voix est indisponible : les services vocaux sont injoignables.',
  },
  'settings.cliFallback.title': {
    en: 'CLI runners — Interactive fallback LLM',
    fr: 'Runners CLI — LLM de secours interactif',
  },
  'settings.cliFallback.description': {
    en: 'All CLI runners can send a startup confirmation or menu to this model when no built-in rule applies. The model can answer yes or no, select an option or confirm with Enter. Without a model, you may need to respond in the terminal.',
    fr: 'Au démarrage, tous les runners CLI peuvent envoyer une demande de confirmation ou un menu à ce modèle si aucune règle intégrée ne s’applique. Le modèle peut répondre par oui ou non, choisir une option ou valider avec Entrée. Sans modèle, vous devrez parfois répondre dans le terminal.',
  },
  'settings.cliFallback.none': { en: '— No model —', fr: '— Aucun modèle —' },
  'dependencies.title': { en: 'Dependencies', fr: 'Dépendances' },
  'dependencies.hint': {
    en: 'This task is blocked until these tasks reach the chosen step.',
    fr: 'Cette tâche est bloquée tant que ces tâches n’ont pas atteint l’étape choisie.',
  },
  'dependencies.parents': { en: 'Parents', fr: 'Parents' },
  'dependencies.parentsHint': {
    en: 'These tasks are blocked until this one reaches the chosen step.',
    fr: 'Ces tâches sont bloquées tant que celle-ci n’a pas atteint l’étape choisie.',
  },
  'dependencies.required': { en: 'Required step', fr: 'Étape requise' },
  'dependencies.requiredSelf': {
    en: 'Step required of this task',
    fr: 'Étape requise pour cette tâche',
  },
  'dependencies.appliesTo': { en: 'Blocks at step', fr: 'Bloque à l’étape' },
  'dependencies.everyStep': { en: 'Every step', fr: 'Toutes les étapes' },
  'dependencies.search': { en: 'Search for a task to add…', fr: 'Rechercher une tâche à ajouter…' },
  'dependencies.noMatch': { en: 'No matching task', fr: 'Aucune tâche trouvée' },
  'dependencies.remove': { en: 'Remove', fr: 'Retirer' },
  'dependencies.blockedBy': { en: 'Blocked by', fr: 'Bloquée par' },
  'dependencies.saveError': {
    en: 'Could not save the dependencies',
    fr: 'Impossible d’enregistrer les dépendances',
  },
  'dependencies.parentsSaveError': {
    en: 'Task created, but its parents could not be linked. Submit again to retry.',
    fr: 'Tâche créée, mais ses parents n’ont pas pu être liés. Validez à nouveau pour réessayer.',
  },
  'chat.newConversation': { en: 'New conversation', fr: 'Nouvelle conversation' },
  'chat.newConversationBusy': {
    en: 'Stop the agent before starting a new conversation',
    fr: 'Arrêtez l’agent avant de démarrer une nouvelle conversation',
  },
  'chat.newConversationConfirm': {
    en: 'Start a new conversation? The current history will be erased, and the agent will restart with a fresh context (sessions, MCP connections, configuration and file tree).',
    fr: 'Démarrer une nouvelle conversation ? L’historique actuel sera effacé et l’agent repartira avec un contexte neuf (sessions, connexions MCP, configuration et arborescence).',
  },
  'chat.newConversationError': {
    en: 'Could not start a new conversation.',
    fr: 'Impossible de démarrer une nouvelle conversation.',
  },
  'chat.messageTokens': { en: 'Message', fr: 'Message' },
  'chat.contextTokens': { en: 'Context', fr: 'Contexte' },
  'chat.inputEstimate': {
    en: 'Estimated text tokens for the first request. Context includes the message, instructions, history and tool definitions. Images are excluded.',
    fr: 'Estimation des tokens de texte du premier appel. Le contexte comprend le message, les instructions, l’historique et les définitions des outils. Les images sont exclues.',
  },
  'recurringTasks.edit': { en: 'Edit', fr: 'Modifier' },
  'recurringTasks.close': { en: 'Close', fr: 'Fermer' },
  'recurringTasks.description': {
    en: 'Description for future runs',
    fr: 'Description des prochaines occurrences',
  },
  'recurringTasks.save': { en: 'Save', fr: 'Enregistrer' },
  'recurringTasks.saveError': {
    en: 'Could not save the recurring task.',
    fr: 'Impossible d’enregistrer la tâche récurrente.',
  },
  'skillLoading.label': { en: 'Plugin loading', fr: 'Chargement des plugins' },
  'skillLoading.inherit': { en: 'Use board setting', fr: 'Hériter du tableau' },
  'skillLoading.eager': { en: 'All at startup', fr: 'Tous au démarrage' },
  'skillLoading.lazy': { en: 'On demand', fr: 'À la demande' },
  'skillLoading.hint': {
    en: 'On demand (default) keeps the prompt short: agents load a plugin when they need it. Agent settings override the board. Pinned plugins always load in full.',
    fr: 'À la demande (par défaut) garde le prompt court : l’agent charge un plugin quand il en a besoin. Le réglage de l’agent prime sur celui du tableau. Les plugins épinglés sont toujours chargés intégralement.',
  },
  'skillLoading.error': {
    en: 'Could not save loading mode.',
    fr: 'Échec de l’enregistrement du mode de chargement.',
  },
  'skillLoading.pinned': { en: 'Always load this plugin', fr: 'Toujours charger ce plugin' },
  'skillLoading.pinHint': {
    en: 'Agents always read a plugin before its first tool call. Pin only rules that must apply even without an MCP tool call.',
    fr: 'Un agent lit toujours un plugin avant le premier appel de ses outils. N’épinglez que des règles qui doivent s’appliquer même sans appel d’outil MCP.',
  },
  'maxToolRounds.label': { en: 'Max tool rounds per turn', fr: 'Tours d’outils max par tour' },
  'maxToolRounds.hint.model': {
    en: 'Successive tool calls allowed in one turn for agents using this model (5–200, empty = 40). Agent settings override it. CLI runners manage their own loop.',
    fr: 'Appels d’outils successifs autorisés dans un tour pour les agents utilisant ce modèle (5–200, vide = 40). Le réglage de l’agent prime. Les runners CLI gèrent leur propre boucle.',
  },
  'maxToolRounds.hint.agent': {
    en: 'Native tool loop budget (5–200, empty = LLM config, 40 by default). A repeated call or error is also stopped by loop detection.',
    fr: 'Budget de la boucle d’outils native (5–200, vide = configuration LLM, 40 par défaut). Un appel ou une erreur répétés sont aussi arrêtés par la détection de boucle.',
  },
  'effort.label': { en: 'Reasoning effort', fr: 'Effort de raisonnement' },
  'effort.inherit.model': { en: 'Model default', fr: 'Défaut du modèle' },
  'effort.inherit.agent': { en: 'Inherit from LLM config', fr: 'Hériter de la configuration LLM' },
  'effort.inherit.task': {
    en: 'Inherit from agent / LLM config',
    fr: 'Hériter de l’agent / configuration LLM',
  },
  'effort.hint': {
    en: 'Task overrides agent, then LLM config. Supported levels depend on the model and runner. Changes apply on the next turn.',
    fr: 'La tâche prime sur l’agent, puis sur la configuration LLM. Les niveaux disponibles dépendent du modèle et du runner. Les changements s’appliquent au prochain tour.',
  },
  'effort.none': { en: 'None', fr: 'Aucun' },
  'effort.minimal': { en: 'Minimal', fr: 'Minimal' },
  'effort.low': { en: 'Low', fr: 'Faible' },
  'effort.medium': { en: 'Medium', fr: 'Moyen' },
  'effort.high': { en: 'High', fr: 'Élevé' },
  'effort.xhigh': { en: 'Extra high', fr: 'Très élevé' },
  'effort.max': { en: 'Maximum', fr: 'Maximum' },
  'terminal.inputIncomplete': {
    en: 'Some keystrokes may be missing. Check the line before pressing Enter.',
    fr: 'Des caractères ont pu être perdus. Vérifiez la ligne avant d’appuyer sur Entrée.',
  },
  'terminal.dismissInputError': {
    en: 'Dismiss input warning',
    fr: 'Masquer l’avertissement de saisie',
  },
  'terminal.authError': {
    en: 'Last sign-in error',
    fr: 'Dernière erreur de connexion',
  },
  'terminal.dismissAuthError': {
    en: 'Dismiss sign-in error',
    fr: 'Masquer l’erreur de connexion',
  },
  'agentTypes.geminiDescription': {
    en: 'Gemini CLI — Google models with per-agent credentials.',
    fr: 'Gemini CLI — modèles Google avec identifiants propres à chaque agent.',
  },
  'task.cpu': { en: 'CPU', fr: 'CPU' },
  'task.gpu': { en: 'GPU', fr: 'GPU' },
  'task.noGpu': { en: 'No GPU', fr: 'Sans GPU' },
  'task.legacyNode': { en: 'Existing placement', fr: 'Placement existant' },
  'task.hardwareOffline': {
    en: 'No runner with this hardware is currently reachable.',
    fr: 'Aucun runner avec ce matériel n’est joignable actuellement.',
  },
  'task.noHardwarePool': {
    en: 'No runner is configured for this combination yet.',
    fr: 'Aucun runner configuré pour cette combinaison pour le moment.',
  },
  'task.autoNode': { en: 'Automatic', fr: 'Automatique' },
  'task.nodesUnavailable': {
    en: 'Could not load runner nodes.',
    fr: 'Impossible de charger les nœuds des runners.',
  },
  'boards.new': { en: 'New board', fr: 'Nouveau tableau' },
  'boards.kanban': { en: 'Kanban', fr: 'Kanban' },
  'boards.name': { en: 'Board name', fr: 'Nom du tableau' },
  'boards.default': { en: 'Board', fr: 'Tableau' },
  'boards.project': { en: 'Project', fr: 'Projet' },
  'boards.cancel': { en: 'Cancel', fr: 'Annuler' },
  'boards.next': { en: 'Edit columns', fr: 'Modifier les colonnes' },
  'boards.create': { en: 'Create', fr: 'Créer' },
  'boards.open': { en: 'Open campaign', fr: 'Ouvrir la campagne' },
  'boards.failed': { en: 'Could not create the board.', fr: 'Impossible de créer le tableau.' },
  'boards.empty': {
    en: 'No boards in this project yet.',
    fr: 'Ce projet ne contient encore aucun tableau.',
  },
  'boards.noProject': {
    en: 'Select or create a project you manage to add a video campaign.',
    fr: 'Sélectionnez ou créez un projet que vous administrez pour ajouter une campagne vidéo.',
  },
  'boards.campaignHint': {
    en: 'One campaign per project, with separate Instagram and YouTube settings.',
    fr: 'Une campagne par projet, avec des réglages distincts pour Instagram et YouTube.',
  },
  'social.title': { en: 'Video campaign', fr: 'Campagne vidéo' },
  'social.refresh': { en: 'Refresh campaign status', fr: 'Actualiser l’état de la campagne' },
  'social.network': { en: 'Publishing network', fr: 'Réseau de publication' },
  'social.loading': { en: 'Loading campaigns…', fr: 'Chargement des campagnes…' },
  'social.loadFailed': {
    en: 'Could not load campaigns.',
    fr: 'Impossible de charger les campagnes.',
  },
  'social.saveFailed': {
    en: 'Could not update this campaign.',
    fr: 'Impossible de modifier cette campagne.',
  },
  'social.connected': { en: 'Account connected', fr: 'Compte connecté' },
  'social.disconnected': { en: 'Account disconnected', fr: 'Compte déconnecté' },
  'social.ready': { en: 'Ready to publish', fr: 'Prêt à publier' },
  'social.published': { en: 'Published', fr: 'Publié' },
  'social.empty': {
    en: 'No new clips. Add a video to the catalog.',
    fr: 'Aucune nouvelle vidéo. Ajoutez une vidéo au catalogue.',
  },
  'social.processing': { en: 'Video processing', fr: 'Vidéo en cours de traitement' },
  'social.retry': { en: 'Next attempt scheduled', fr: 'Nouvelle tentative planifiée' },
  'social.review': {
    en: 'Check publication on the network',
    fr: 'Publication à vérifier sur le réseau',
  },
  'social.credentialsRequired': {
    en: 'Reconnect the publishing account',
    fr: 'Reconnectez le compte de publication',
  },
  'social.paused': { en: 'Paused', fr: 'En pause' },
  'social.preview': {
    en: 'Video verified for preview',
    fr: 'Vidéo vérifiée pour l’aperçu',
  },
  'social.previewMode': {
    en: 'Preview environment. This campaign checks the catalog and video without publishing or connecting an account.',
    fr: 'Environnement de prévisualisation. La campagne vérifie le catalogue et la vidéo sans publier ni connecter de compte.',
  },
  'social.enablePreview': {
    en: 'Enable scheduled preview',
    fr: 'Activer la prévisualisation planifiée',
  },
  'social.pending': { en: 'Pending', fr: 'En attente' },
  'social.submitting': { en: 'Submitting', fr: 'Envoi en cours' },
  'social.skipped': { en: 'Previously published', fr: 'Déjà publié' },
  'social.next': { en: 'Next run', fr: 'Prochaine exécution' },
  'social.configure': { en: 'Configure campaign', fr: 'Configurer la campagne' },
  'social.pause': { en: 'Pause', fr: 'Mettre en pause' },
  'social.resume': { en: 'Enable publishing', fr: 'Activer la diffusion' },
  'social.disconnect': { en: 'Disconnect account', fr: 'Déconnecter le compte' },
  'social.disconnectConfirm': {
    en: 'Disconnect this account and pause its campaign? Publication history stays available.',
    fr: 'Déconnecter le compte et mettre sa campagne en pause ? L’historique restera disponible.',
  },
  'social.catalog': { en: 'Video catalog URL (JSON)', fr: 'URL du catalogue vidéo (JSON)' },
  'social.interval': {
    en: 'Hours between publications',
    fr: 'Délai entre deux publications (heures)',
  },
  'social.connect': {
    en: 'Connect the publishing account',
    fr: 'Connecter le compte de publication',
  },
  'social.replaceCredentials': {
    en: 'Replace account credentials',
    fr: 'Remplacer les identifiants du compte',
  },
  'social.instagramHelp': {
    en: 'In Meta App Dashboard, open Instagram → API setup with Instagram login. Generate a long-lived token for your professional account with basic and content publishing access.',
    fr: 'Dans le tableau de bord Meta, ouvrez Instagram → Configuration de l’API avec Instagram Login. Générez un jeton longue durée pour le compte professionnel avec accès au profil et à la publication.',
  },
  'social.youtubeHelp': {
    en: 'Use your Google Desktop OAuth client and the refresh token created by scripts/youtube-authorize.mjs for the publishing channel.',
    fr: 'Utilisez le client OAuth Google pour ordinateur et le jeton de renouvellement que scripts/youtube-authorize.mjs a créé pour la chaîne à utiliser.',
  },
  'social.accessToken': { en: 'Long-lived Instagram token', fr: 'Jeton Instagram longue durée' },
  'social.clientId': { en: 'Google client ID', fr: 'Identifiant du client Google' },
  'social.clientSecret': { en: 'Google client secret', fr: 'Secret du client Google' },
  'social.refreshToken': { en: 'Google refresh token', fr: 'Jeton de renouvellement Google' },
  'social.previouslyPublished': {
    en: 'Clip IDs already published on this network (optional, one per line)',
    fr: 'Identifiants des vidéos déjà publiées sur ce réseau (facultatif, un par ligne)',
  },
  'social.enable': { en: 'Enable scheduled publishing', fr: 'Activer la diffusion planifiée' },
  'social.save': { en: 'Save campaign', fr: 'Enregistrer la campagne' },
  'social.cancel': { en: 'Cancel', fr: 'Annuler' },
  'social.history': { en: 'Publication history', fr: 'Historique des publications' },
  'social.noHistory': { en: 'No publications recorded.', fr: 'Aucune publication enregistrée.' },
  'social.remoteId': { en: 'Platform ID', fr: 'Identifiant sur le réseau' },
  'social.verify': {
    en: 'Check this clip on the publishing account before choosing an action.',
    fr: 'Vérifiez la présence de cette vidéo sur le compte avant de choisir une action.',
  },
  'social.markPublished': {
    en: 'Present — mark as published',
    fr: 'Présente — marquer comme publiée',
  },
  'social.retryAbsent': {
    en: 'Absent — retry publication',
    fr: 'Absente — relancer la publication',
  },
  'social.invalidCatalog': {
    en: 'Enter an HTTPS catalog URL without embedded credentials or a fragment.',
    fr: 'Saisissez une URL HTTPS de catalogue sans identifiants ni fragment.',
  },
  'social.invalidInterval': {
    en: 'Enter a whole number of hours from 1 to 8760.',
    fr: 'Saisissez un nombre entier entre 1 et 8760 heures.',
  },
  'social.completeCredentials': {
    en: 'Complete all account credentials before enabling the campaign.',
    fr: 'Renseignez tous les identifiants du compte pour activer la campagne.',
  },
  'authBrowser.interactions': {
    en: 'Sharing lets the selected agents read, click, fill forms and upload files with this account, including publishing when requested. Pause sharing to suspend their access.',
    fr: 'Le partage permet aux agents sélectionnés de lire, cliquer, remplir des formulaires et téléverser des fichiers avec ce compte, y compris publier sur demande. Mettez le partage en pause pour suspendre leur accès.',
  },
  'authBrowser.lifetime': { en: 'Session lifetime', fr: 'Durée de vie de la session' },
  'authBrowser.lifetimeHelp': {
    en: 'Beyond 8 hours, the session no longer expires after 30 minutes without use: the server revisits the website every few hours so it can renew its cookies.',
    fr: 'Au-delà de 8 heures, la session n’expire plus après 30 minutes sans utilisation : le serveur revisite le site toutes les quelques heures pour qu’il renouvelle ses cookies.',
  },
  'authBrowser.lifetime.8': { en: '8 hours', fr: '8 heures' },
  'authBrowser.lifetime.24': { en: '24 hours', fr: '24 heures' },
  'authBrowser.lifetime.168': { en: '7 days', fr: '7 jours' },
  'authBrowser.lifetime.720': { en: '30 days', fr: '30 jours' },
  'authBrowser.autoLogin': { en: 'Automatic sign-in', fr: 'Reconnexion automatique' },
  'authBrowser.autoLoginOn': {
    en: 'Credentials stored: when the website rejects the session, the server signs in again by itself.',
    fr: 'Identifiants enregistrés : si le site rejette la session, le serveur se reconnecte seul.',
  },
  'authBrowser.autoLoginSetup': {
    en: 'Set up automatic sign-in',
    fr: 'Configurer la reconnexion automatique',
  },
  'authBrowser.autoLoginWarning': {
    en: 'The password (and the two-factor secret) are stored encrypted on the server and typed only into this website’s own sign-in form. Agents never see them. Captchas, SMS codes, device approvals and external sign-in providers (e.g. “Sign in with Google”) cannot be completed automatically. After 3 failed attempts, automatic sign-in stops until you retry.',
    fr: 'Le mot de passe (et le secret à deux facteurs) sont stockés chiffrés sur le serveur et saisis uniquement dans le formulaire de connexion de ce site. Les agents ne les voient jamais. Captchas, codes SMS, validations sur un appareil et fournisseurs de connexion externes (ex. « Se connecter avec Google ») ne peuvent pas être franchis automatiquement. Après 3 échecs, la reconnexion automatique s’arrête jusqu’à ce que vous réessayiez.',
  },
  'authBrowser.username': { en: 'Username or email', fr: 'Identifiant ou e-mail' },
  'authBrowser.password': { en: 'Password', fr: 'Mot de passe' },
  'authBrowser.totpSecret': {
    en: 'Two-factor (TOTP) secret, optional',
    fr: 'Secret à deux facteurs (TOTP), facultatif',
  },
  'authBrowser.loginUrl': {
    en: 'Sign-in page, optional (on the same website)',
    fr: 'Page de connexion, facultative (sur le même site)',
  },
  'authBrowser.saveCredentials': { en: 'Save credentials', fr: 'Enregistrer les identifiants' },
  'authBrowser.relogin': { en: 'Sign in again now', fr: 'Se reconnecter maintenant' },
  'authBrowser.clearCredentials': { en: 'Remove credentials', fr: 'Supprimer les identifiants' },
  'authBrowser.cancel': { en: 'Cancel', fr: 'Annuler' },
  'decision.choice': { en: 'Model choice', fr: 'Choix du modèle' },
  'autoRetry.title': { en: 'Auto-retry', fr: 'Relance automatique' },
  'autoRetry.help': {
    en: 'While a task stays idle in this column, re-run the column flow from its entry.',
    fr: 'Tant qu’une tâche reste inactive dans cette colonne, relancer le flux de la colonne depuis son entrée.',
  },
  'autoRetry.every': { en: 'Re-run every (min)', fr: 'Relancer toutes les (min)' },
  'autoRetry.maxRetries': { en: 'Max re-runs (0 = no limit)', fr: 'Relances max (0 = illimité)' },
  'autoRetry.escalateAfter': {
    en: 'Extra instruction after (min in column)',
    fr: 'Instruction supplémentaire après (min dans la colonne)',
  },
  'autoRetry.instructions': {
    en: 'Instruction added to the agents of this column from then on…',
    fr: 'Instruction ajoutée aux agents de cette colonne à partir de ce moment…',
  },
  'autoRetry.needsInstructions': {
    en: 'Enter the instruction to send after this delay.',
    fr: 'Saisir l’instruction à envoyer après ce délai.',
  },
  'autoRetry.needsTransition': {
    en: 'Add an on-enter or conditional action to this column: that is the flow that is re-run.',
    fr: 'Ajouter une action à l’entrée ou conditionnelle à cette colonne : c’est le flux qui est relancé.',
  },
  'autoRetry.summary': { en: 'every {n} min', fr: 'toutes les {n} min' },
  'autoRetry.summaryEscalation': {
    en: 'instruction after {n} min',
    fr: 'instruction après {n} min',
  },
  'autoRetry.off': { en: 'off', fr: 'désactivée' },
  'autoRetry.historyRetry': { en: 'auto-retry', fr: 'relance auto' },
  'autoRetry.historyEscalation': {
    en: 'auto-retry with instruction',
    fr: 'relance auto avec instruction',
  },
  'decision.fallbackUsed': { en: 'low confidence', fr: 'confiance insuffisante' },
  'decision.provider': {
    en: 'Decision model (Jev / System One)',
    fr: 'Modèle de décision (Jev / System One)',
  },
  'decision.providerHelp': {
    en: 'For board decision actions and the workflow Role Router. AIFabric: d3-mini, no API key. Jev: https://api.typesafe.ai, model jev-latest and your API key. This model cannot run an agent or chat.',
    fr: 'Pour les actions de décision des boards et le routeur de rôles des workflows. AIFabric : d3-mini, sans clé API. Jev : https://api.typesafe.ai, modèle jev-latest et votre clé API. Ce modèle ne peut pas exécuter un agent ou un chat.',
  },
  'decision.endpoint': { en: '(base URL or /v1/systemone)', fr: '(URL de base ou /v1/systemone)' },
  'decision.action': { en: 'Route with a decision model', fr: 'Trier avec un modèle de décision' },
  'decision.actionHelp': {
    en: 'Classify the task title, description, type and priority into an allowed column, without running an agent.',
    fr: 'Classer le titre, la description, le type et la priorité de la tâche dans une colonne autorisée, sans lancer un agent.',
  },
  'decision.model': { en: 'Decision model', fr: 'Modèle de décision' },
  'decision.selectModel': { en: 'Select a model…', fr: 'Choisir un modèle…' },
  'decision.unavailableModel': {
    en: 'Model unavailable — select another',
    fr: 'Modèle indisponible — en choisir un autre',
  },
  'decision.loadError': {
    en: 'Could not load models. Reopen the editor to retry.',
    fr: 'Impossible de charger les modèles. Rouvrir l’éditeur pour réessayer.',
  },
  'decision.noModels': {
    en: 'Add a decision model in Admin → LLM Configurations.',
    fr: 'Ajouter un modèle de décision dans Admin → Configurations LLM.',
  },
  'decision.instructions': { en: 'Decision question', fr: 'Question de décision' },
  'decision.instructionsPlaceholder': {
    en: 'Which team should handle this task?',
    fr: 'Quelle équipe doit traiter cette tâche ?',
  },
  'decision.destination': { en: 'Destination column', fr: 'Colonne de destination' },
  'decision.criteria': { en: 'When to choose this column', fr: 'Quand choisir cette colonne' },
  'decision.missingColumn': { en: 'deleted column', fr: 'colonne supprimée' },
  'decision.remove': { en: 'Remove', fr: 'Retirer' },
  'decision.addRoute': { en: 'Add destination', fr: 'Ajouter une destination' },
  'decision.confidence': { en: 'Minimum confidence (0–1)', fr: 'Confiance minimale (0–1)' },
  'decision.fallback': { en: 'If confidence is too low', fr: 'Si la confiance est insuffisante' },
  'decision.manualReview': { en: 'Stop for manual review', fr: 'Arrêter pour revue manuelle' },
  'decision.confidenceHelp': {
    en: 'Calibrate the threshold on your tasks. Service errors or invalid answers stop the workflow with an error. A fallback column is used only for valid answers below the threshold.',
    fr: 'Calibrer le seuil sur vos tâches. Une erreur du service ou une réponse invalide arrête le workflow avec une erreur. Le repli est utilisé uniquement pour une réponse valide sous le seuil.',
  },
  'decision.invalidAction': {
    en: 'Complete the decision action: model, question, at least two distinct existing columns with criteria, and a confidence threshold between 0 and 1.',
    fr: 'Compléter l’action de décision : modèle, question, au moins deux colonnes existantes distinctes avec leurs critères, et seuil de confiance entre 0 et 1.',
  },
  // Navbar
  'nav.features': { en: 'Features', fr: 'Fonctionnalités' },
  'nav.product': { en: 'Product', fr: 'Produit' },
  'nav.signIn': { en: 'Sign In', fr: 'Connexion' },

  // Hero
  'hero.badge': {
    en: 'Multi-Agent Orchestration Platform',
    fr: "Plateforme d'orchestration multi-agents",
  },
  'hero.title.part1': { en: 'Your AI Team,', fr: 'Votre équipe IA,' },
  'hero.title.highlight': { en: 'Orchestrated', fr: 'Orchestrée' },
  'hero.subtitle': {
    en: 'Deploy, coordinate, and monitor autonomous AI agents working together on your projects. Built for teams who need real results, not just conversations.',
    fr: 'Déployez, coordonnez et supervisez des agents IA autonomes travaillant ensemble sur vos projets. Conçu pour les équipes qui veulent des résultats concrets.',
  },

  // CTA cards
  'cta.contact.title': { en: 'Free to Test', fr: 'Essai gratuit' },
  'cta.contact.desc': {
    en: 'Try PulsarTeam free for 15 days with 1 AI agent. Just log in — no credit card required.',
    fr: "Essayez PulsarTeam gratuitement pendant 15 jours avec 1 agent IA. Connectez-vous, c'est tout — aucune carte bancaire requise.",
  },
  'cta.contact.descShort': {
    en: '15 days free with 1 AI agent. Just log in!',
    fr: '15 jours gratuits avec 1 agent IA. Connectez-vous !',
  },
  'cta.enterprise.title': { en: 'Enterprise', fr: 'Entreprise' },
  'cta.enterprise.desc': {
    en: 'Dedicated instance, custom integrations, SLA and priority support for your organization.',
    fr: 'Instance dédiée, intégrations sur mesure, SLA et support prioritaire pour votre organisation.',
  },
  'cta.enterprise.descShort': {
    en: 'Dedicated instance with SLA and priority support.',
    fr: 'Instance dédiée avec SLA et support prioritaire.',
  },
  'cta.support.title': { en: 'Request Support', fr: 'Demander du support' },
  'cta.support.desc': {
    en: 'Already running PulsarTeam? Get expert support from our team.',
    fr: 'Vous utilisez déjà PulsarTeam ? Bénéficiez du support de notre équipe.',
  },
  'cta.support.descShort': {
    en: 'Get expert help for your instance.',
    fr: "Obtenez l'aide d'experts pour votre instance.",
  },
  'cta.contactUs': { en: 'Contact us', fr: 'Nous contacter' },
  'cta.getStarted': { en: 'Get started', fr: 'Commencer' },
  'cta.tryFree': { en: 'Try it free', fr: 'Essayer gratuitement' },

  // Features section
  'features.title': {
    en: 'Everything you need to run an AI team',
    fr: "Tout ce qu'il faut pour gérer une équipe IA",
  },
  'features.subtitle': {
    en: 'From agent management to cost monitoring, PulsarTeam gives you full control over your autonomous workforce.',
    fr: 'De la gestion des agents au suivi des coûts, PulsarTeam vous donne un contrôle total sur vos agents autonomes.',
  },
  'features.agentMgmt.title': { en: 'Agent Management', fr: 'Gestion des agents' },
  'features.agentMgmt.desc': {
    en: 'Create and configure AI agents with custom prompts, models, and capabilities. Monitor status, messages, and token usage in real time.',
    fr: 'Créez et configurez des agents IA avec des prompts, modèles et capacités personnalisés. Surveillez leur statut, messages et utilisation de tokens en temps réel.',
  },
  'features.kanban.title': { en: 'Kanban Task Boards', fr: 'Tableaux Kanban' },
  'features.kanban.desc': {
    en: 'Organize work with drag-and-drop boards. Agents pick up tasks, execute them autonomously, and report results as they progress.',
    fr: 'Organisez le travail avec des tableaux drag-and-drop. Les agents prennent les tâches, les exécutent et rapportent leurs résultats au fur et à mesure.',
  },
  'features.projects.title': { en: 'Project Workspaces', fr: 'Espaces de projets' },
  'features.projects.desc': {
    en: 'Scope agents to projects with objectives, rules, and context. Track progress with statistics, charts, and resolution metrics.',
    fr: 'Associez les agents à des projets avec objectifs, règles et contexte. Suivez la progression avec statistiques, graphiques et métriques.',
  },
  'features.budget.title': { en: 'Budget Control', fr: 'Contrôle budgétaire' },
  'features.budget.desc': {
    en: 'Set spending limits per model. Track daily costs, token breakdown, and usage trends with real-time dashboards.',
    fr: "Définissez des limites de dépenses par modèle. Suivez les coûts quotidiens et l'utilisation des tokens avec des tableaux de bord en temps réel.",
  },
  'features.swarm.title': { en: 'Swarm Orchestration', fr: 'Orchestration en essaim' },
  'features.swarm.desc': {
    en: 'Agents delegate tasks to each other, hand off context, and collaborate. The Swarm Leader coordinates complex multi-step workflows.',
    fr: 'Les agents se délèguent des tâches, transmettent le contexte et collaborent. Le Swarm Leader coordonne les workflows complexes.',
  },
  'features.multiProvider.title': { en: 'Multi-Provider', fr: 'Multi-fournisseur' },
  'features.multiProvider.desc': {
    en: 'Connect any LLM provider: Anthropic Claude, OpenAI GPT, Mistral, Ollama, vLLM, Google. Switch models per agent without code changes.',
    fr: "Connectez n'importe quel fournisseur LLM : Anthropic Claude, OpenAI GPT, Mistral, Ollama, vLLM, Google. Changez de modèle par agent sans modifier le code.",
  },
  'features.sandbox.title': { en: 'Sandboxed Execution', fr: 'Exécution isolée' },
  'features.sandbox.desc': {
    en: 'Agents run code in isolated Docker containers with full dev environments. Git, Node, Python, Go, and more out of the box.',
    fr: 'Les agents exécutent du code dans des conteneurs Docker isolés avec des environnements de développement complets. Git, Node, Python, Go et plus.',
  },
  'features.plugins.title': { en: 'Plugins & MCP', fr: 'Plugins & MCP' },
  'features.plugins.desc': {
    en: 'Extend agents with plugins and Model Context Protocol servers. Connect to Slack, OneDrive, databases, or any custom tool.',
    fr: 'Étendez les agents avec des plugins et des serveurs MCP. Connectez-les à Slack, OneDrive, des bases de données ou tout outil personnalisé.',
  },
  'features.openSource.title': { en: 'Open Source', fr: 'Open Source' },
  'features.openSource.desc': {
    en: 'Self-host on your infrastructure. Full control over data, models, and configuration. Licensed under AGPL-3.0.',
    fr: 'Hébergez sur votre infrastructure. Contrôle total sur les données, modèles et configuration. Sous licence AGPL-3.0.',
  },

  // Screenshots
  'screenshots.title': { en: 'See it in action', fr: 'Voyez-le en action' },
  'screenshots.subtitle': {
    en: 'A modern, responsive interface designed for managing complex AI workflows.',
    fr: 'Une interface moderne et responsive conçue pour gérer des workflows IA complexes.',
  },
  'screenshots.agents.label': { en: 'Agent Management', fr: 'Gestion des agents' },
  'screenshots.agents.caption': {
    en: 'Monitor and manage your AI agents in real time with detailed metrics and status indicators.',
    fr: 'Surveillez et gérez vos agents IA en temps réel avec des métriques détaillées et des indicateurs de statut.',
  },
  'screenshots.tasks.label': { en: 'Kanban Board', fr: 'Tableau Kanban' },
  'screenshots.tasks.caption': {
    en: 'Organize work across customizable boards with drag-and-drop columns and agent assignments.',
    fr: "Organisez le travail sur des tableaux personnalisables avec des colonnes drag-and-drop et l'assignation d'agents.",
  },
  'screenshots.projects.label': { en: 'Project Analytics', fr: 'Analytique de projets' },
  'screenshots.projects.caption': {
    en: 'Track project progress with detailed statistics, resolution times, and ticket trends.',
    fr: 'Suivez la progression des projets avec des statistiques détaillées, des temps de résolution et des tendances.',
  },
  'screenshots.budget.label': { en: 'Cost Control', fr: 'Contrôle des coûts' },
  'screenshots.budget.caption': {
    en: 'Monitor spending by model, track daily costs against budgets, and optimize token usage.',
    fr: "Surveillez les dépenses par modèle, suivez les coûts quotidiens et optimisez l'utilisation des tokens.",
  },

  // How it works
  'howItWorks.title': { en: 'How it works', fr: 'Comment ça fonctionne' },
  'howItWorks.step1.title': { en: 'Configure Agents', fr: 'Configurez les agents' },
  'howItWorks.step1.desc': {
    en: 'Choose models, set system prompts, assign plugins and tools. Each agent gets its own sandboxed workspace.',
    fr: 'Choisissez les modèles, définissez les prompts système, assignez des plugins et outils. Chaque agent a son propre espace de travail isolé.',
  },
  'howItWorks.step2.title': { en: 'Create Workflows', fr: 'Créez les workflows' },
  'howItWorks.step2.desc': {
    en: 'Add tasks to your Kanban board. Assign them to agents or let the Swarm Leader delegate automatically.',
    fr: 'Ajoutez des tâches à votre tableau Kanban. Assignez-les aux agents ou laissez le Swarm Leader les déléguer automatiquement.',
  },
  'howItWorks.step3.title': { en: 'Monitor & Ship', fr: 'Supervisez et livrez' },
  'howItWorks.step3.desc': {
    en: 'Watch agents work in real time. Review code, track costs, and merge results. Ship faster than ever.',
    fr: 'Observez les agents travailler en temps réel. Relisez le code, suivez les coûts et mergez les résultats. Livrez plus vite que jamais.',
  },

  // Bottom CTA
  'bottomCta.title': {
    en: 'Ready to orchestrate your AI team?',
    fr: 'Prêt à orchestrer votre équipe IA ?',
  },
  'bottomCta.subtitle': {
    en: 'Choose how you want to get started with PulsarTeam.',
    fr: 'Choisissez comment démarrer avec PulsarTeam.',
  },

  // Footer
  'footer.tagline': {
    en: 'Open-source multi-agent orchestration platform. Licensed under AGPL-3.0.',
    fr: "Plateforme open-source d'orchestration multi-agents. Sous licence AGPL-3.0.",
  },
  'footer.terms': { en: 'Terms and Conditions', fr: 'Conditions générales' },
  'footer.privacy': { en: 'Data & Privacy', fr: 'Données & Confidentialité' },

  // Login panel
  'login.title': { en: 'Sign In', fr: 'Connexion' },
  'login.username': { en: 'Username', fr: "Nom d'utilisateur" },
  'login.usernamePlaceholder': { en: 'Enter username', fr: "Entrez votre nom d'utilisateur" },
  'login.password': { en: 'Password', fr: 'Mot de passe' },
  'login.passwordPlaceholder': { en: 'Enter password', fr: 'Entrez votre mot de passe' },
  'login.submit': { en: 'Sign In', fr: 'Se connecter' },
  'login.connecting': { en: 'Connecting...', fr: 'Connexion...' },
  'login.or': { en: 'or', fr: 'ou' },
  'login.google': { en: 'Sign in with Google', fr: 'Se connecter avec Google' },
  'login.microsoft': { en: 'Sign in with Microsoft', fr: 'Se connecter avec Microsoft' },
  'login.github': { en: 'Sign in with GitHub', fr: 'Se connecter avec GitHub' },
  'login.oauthRedirecting': { en: 'Redirecting...', fr: 'Redirection...' },
  'login.secure': {
    en: 'Secure multi-agent management interface',
    fr: 'Interface sécurisée de gestion multi-agents',
  },

  // Account approval notice (new OAuth accounts wait for an administrator)
  'login.pendingTitle': {
    en: 'Account awaiting validation',
    fr: 'Compte en attente de validation',
  },
  'login.pendingMessage': {
    en: 'Your account was created and is awaiting validation by an administrator. You will be able to sign in once it is approved.',
    fr: "Votre compte a été créé et est en attente de validation par un administrateur. Vous pourrez vous connecter dès qu'il sera approuvé.",
  },
  'login.rejectedTitle': { en: 'Access request declined', fr: "Demande d'accès refusée" },
  'login.rejectedMessage': {
    en: 'Your access request was declined.',
    fr: "Votre demande d'accès a été refusée.",
  },
  'login.noticeClose': { en: 'OK', fr: 'OK' },

  // Contact form
  'contact.title': { en: 'Contact Us', fr: 'Nous contacter' },
  'contact.titleSupport': { en: 'Request Support', fr: 'Demander du support' },
  'contact.subtitle': {
    en: "Tell us about your needs and we'll help you set up PulsarTeam in your organization.",
    fr: 'Décrivez vos besoins et nous vous aiderons à mettre en place PulsarTeam dans votre organisation.',
  },
  'contact.subtitleSupport': {
    en: 'Describe your issue and our team will get back to you.',
    fr: 'Décrivez votre problème et notre équipe vous recontactera.',
  },
  'contact.name': { en: 'Name', fr: 'Nom' },
  'contact.namePlaceholder': { en: 'Your name', fr: 'Votre nom' },
  'contact.email': { en: 'Email', fr: 'Email' },
  'contact.emailPlaceholder': { en: 'you@company.com', fr: 'vous@entreprise.com' },
  'contact.phone': { en: 'Phone', fr: 'Téléphone' },
  'contact.phonePlaceholder': { en: '+33 6 12 34 56 78', fr: '+33 6 12 34 56 78' },
  'contact.company': { en: 'Company', fr: 'Entreprise' },
  'contact.companyPlaceholder': { en: 'Your company name', fr: 'Nom de votre entreprise' },
  'contact.message': { en: 'Message', fr: 'Message' },
  'contact.messagePlaceholder': {
    en: 'Tell us about your project and needs...',
    fr: 'Décrivez votre projet et vos besoins...',
  },
  'contact.messagePlaceholderSupport': {
    en: 'Describe the issue you need help with...',
    fr: "Décrivez le problème pour lequel vous avez besoin d'aide...",
  },
  'contact.submit': { en: 'Submit', fr: 'Envoyer' },
  'contact.sending': { en: 'Sending...', fr: 'Envoi...' },
  'contact.successTitle': { en: 'Request Submitted!', fr: 'Demande envoyée !' },
  'contact.successMessage': {
    en: "We'll get back to you as soon as possible.",
    fr: 'Nous vous recontacterons dès que possible.',
  },
  'contact.close': { en: 'Close', fr: 'Fermer' },

  // Common
  'common.delete': { en: 'Delete', fr: 'Supprimer' },
  'common.confirmDeleteColumn': { en: 'Delete this column?', fr: 'Supprimer cette colonne ?' },

  // Board settings — workflow columns
  'boardSettings.loadingWorkflow': { en: 'Loading workflow…', fr: 'Chargement du workflow…' },
  'boardSettings.workflowSection': { en: 'Workflow Columns', fr: 'Colonnes du workflow' },
  'boardSettings.workflowSubtitle': {
    en: 'Configure the columns that appear on this board.',
    fr: 'Configurez les colonnes qui apparaissent sur ce tableau.',
  },
  'boardSettings.newColumnPlaceholder': {
    en: 'New column title',
    fr: 'Titre de la nouvelle colonne',
  },
  'boardSettings.addColumn': { en: 'Add column', fr: 'Ajouter une colonne' },
  'boardSettings.newColumnColorAria': {
    en: 'New column color',
    fr: 'Couleur de la nouvelle colonne',
  },
  'boardSettings.columnColorAriaPrefix': { en: 'Color for', fr: 'Couleur pour' },
} as const;

export type TranslationKey = keyof typeof translations;

export function t(key: TranslationKey, lang: Lang): string {
  const entry = translations[key];
  if (!entry) return key;
  return entry[lang] || entry['en'];
}

export default translations;
