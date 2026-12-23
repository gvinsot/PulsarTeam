# Tableaux Kanban et campagnes vidéo

Décision du 23 décembre 2026

Un onglet de la vue Workflows porte un type. Le Kanban accepte des tâches, des agents et des plugins. Une campagne vidéo hérite des droits du projet et regroupe ses canaux Instagram et YouTube.

Les Kanbans restent dans `boards`. Les clés étrangères vers cette table servent à valider les affectations. Les tableaux propres à un projet sont enregistrés dans `project_boards`, avec une contrainte d’unicité par projet et par type. Cette séparation permet de créer une campagne sans Kanban. La suppression du dernier Kanban laisse la campagne intacte.

La migration crée un onglet par projet ayant déjà des canaux. Les canaux, les identifiants chiffrés et les reçus restent en place. Les configurations directes par API ou MCP créent l’onglet dans la transaction du canal.

Pour ajouter un type de tableau de projet, étendre la validation de création, la contrainte SQL par migration et le contrat TypeScript. Déclarer son libellé et son icône dans `boardTypes` et sa vue dans `projectBoardViews`. Vérifier les droits de création et de lecture du nouveau type.
