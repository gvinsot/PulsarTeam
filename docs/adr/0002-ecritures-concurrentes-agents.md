# Écritures concurrentes sur les agents

Décision du 29 décembre 2026

## Problème

Chaque instance de l’API garde ses agents en mémoire. `saveAgent` réécrivait tout le JSON de l’agent : une instance dont la copie était ancienne effaçait les changements des autres. Le cas est reproduit par `agentConcurrentWrites.test.ts`. Il ne se limite pas aux déploiements (`start-first`) : la production et la QA partagent la base en permanence.

## Écritures recensées

| Appelant de `saveAgent`                                    | Champs concernés                                                                    |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `agentManager/crud.ts`                                     | réglages, `ownerId`, `boardId`, `credentials`, `mcpAuth`, `project`, lots, création |
| `agentManager/chat.ts`, `chatTurn.ts`                      | `conversationHistory`, `metrics`, `runnerSessions`                                  |
| `agentManager/conversation.ts`, `compaction.ts`            | `conversationHistory`, `runnerSessions`, `loadedSkills`, `projectContexts`          |
| `agentManager/actionLogs.ts`                               | `actionLogs`                                                                        |
| `agentManager/agentFeatures.ts`                            | `ragDocuments`, `skills`, `mcpServers`                                              |
| `agentManager/status.ts`                                   | `status`, `currentTask`, `currentThinking`                                          |
| `agentManager/taskResume.ts`, `tools.ts`, `tools/handlers.ts` | `project`, `projectChangedAt`, plan de tâche                                        |
| `workflow/actionExecutor.ts`, `execution/taskPlacement.ts` | `project`, `projectChangedAt`, `runnerNode`                                         |
| `security/externalRunProfile.ts`                           | `securityProfile`, remise à zéro de la conversation                                 |

Autres écritures de la table : `deleteAgentFromDb`, les migrations (`removeLegacyDefaultBoards` compris) et les clés étrangères `ON DELETE SET NULL` sur `owner_id` et `board_id`.

## Décision

**Écriture conditionnelle.** La colonne `agents.version` augmente à chaque écriture. `saveAgent` n’écrit que si la version est celle qu’il connaît. Sinon il relit la ligne, fusionne et recommence. Les écritures d’un même agent dans un même processus sont mises en file. Celles qui attendent sont regroupées. Le dernier état commun est gardé en mémoire sous forme de texte JSON, soit une copie de plus par agent.

**Fusion à trois voies** (`database/agentMerge.ts`) entre la copie locale, la ligne en base et le dernier état commun :

| Cas                                                             | Résultat                                                                       |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Champ modifié d’un seul côté                                    | cette modification est gardée                                                  |
| Même champ simple modifié des deux côtés                        | La dernière écriture gagne sauf en cas de levée concurrente du confinement. Le conflit est signalé. |
| Listes (historique, journaux, documents, plugins, serveurs MCP) | les ajouts et les retraits des deux côtés s’appliquent                         |
| Dictionnaires (`credentials`, `mcpAuth`, permissions…)          | fusion clé par clé, dernière écriture gagnante sur une même clé                |
| `metrics`                                                       | les deux incréments s’additionnent                                             |
| `status`, `currentTask`, `currentThinking`, champs `_*`         | La copie locale reste en mémoire, sous réserve de la réinitialisation du contexte décrite ci-dessous. |
| Agent supprimé ailleurs                                         | il n’est pas recréé : `saveAgent` renvoie `false` et l’agent quitte la mémoire |

### Dépôt et confinement

La fusion arbitre `project` et `securityProfile` séparément. Si une instance passe du dépôt A au dépôt B pendant qu’une autre active le profil externe sur A, le résultat est le dépôt B avec le profil externe, quel que soit l’ordre des sauvegardes. La date `projectChangedAt` suit le dépôt retenu.

Une sortie explicite du confinement est valable si le profil n’a pas changé depuis la lecture. Si une instance retire le profil pendant qu’une autre le remplace par un nouveau profil externe, **la restriction l’emporte** et le conflit sur `securityProfile` est signalé. La tâche normale ne démarre pas avec le profil de l’autre tâche. Entre deux profils externes concurrents, la dernière écriture gagne et le conflit est signalé.

L’historique, les sessions CLI et les compétences chargées dépendent du couple dépôt et profil retenu.

- Si les deux copies correspondent, la fusion habituelle s’applique.
- Si une seule correspond, elle fournit la conversation. Les nouveaux messages d’un autre dépôt peuvent être rangés sous ce dépôt dans `projectContexts` s’ils viennent d’un contexte normal. Lors d’un changement de dépôt, un agent confiné ne sauvegarde ni ne restaure de conversation dans `projectContexts`.
- Si aucune ne correspond, l’agent repart avec un historique vide, sans session CLI ni compétence chargée. Les champs dont le contenu a été écarté sont signalés. L’état de réflexion et de compaction est réinitialisé quand la copie locale change de contexte.

### Rafraîchissement et signalement

La fusion modifie l’objet en mémoire avant la nouvelle écriture. L’interface reçoit `agent:updated`. Une instance sans conflit relit aussi la ligne avant de lancer une tâche (`refreshAgent`), pour ne pas partir d’un dépôt, d’un nœud ou d’un profil de sécurité périmé. En dehors de ces deux moments, une copie peut rester ancienne. La prochaine écriture sera conditionnée à la version connue.

**Signalement.** Un conflit laisse un avertissement `[AgentSync]` dans les logs et une entrée dans le journal d’actions de l’agent. Seuls les noms des champs sont écrits, jamais leurs valeurs.

## Ancienne version de l’API

Elle continue d’écrire sans connaître `version`. Un trigger la reconnaît à ce que `version` n’a pas changé, puis :

1. incrémente la version, ce qui rend l’écriture visible aux nouvelles instances ;
2. repère les champs que cette instance n’a pas modifiés (voir ci-dessous) : la valeur plus récente est conservée ;
3. note dans `unversioned_conflicts` les champs en conflit. La prochaine instance à jour qui détecte cette écriture les signale. Elle récupère aussi les éléments de liste qu’elle avait ajoutés si le contexte le permet.

La migration `202612290002_agent_context` remplace la fonction du trigger. Elle applique les mêmes règles de choix du dépôt, de la date, du profil et de la conversation aux écritures sans version. Une modification de l’historique ou du dépôt par une ancienne instance ne peut donc pas, à elle seule, lever un confinement concurrent.

### Signaler un conflit antérieur au démarrage

Une instance qui démarre après l’écriture d’une ancienne version charge directement le résultat : elle n’a rien à fusionner et ne verrait donc pas le conflit. La migration `202612290004_agent_conflict_reports` ajoute `unversioned_reported`, la dernière écriture sans version dont les conflits ont été signalés.

- `getAllAgents` lit les conflits non signalés. `loadFromDatabase` les signale au démarrage. À défaut, la première sauvegarde ou relecture de l’agent s’en charge. Une simple consultation (`GET /agents/orphans`) ne signale et n’acquitte rien.
- `saveAgent` acquitte le conflit dans la même écriture que l’entrée du journal d’actions. Si l’instance s’arrête avant, la suivante le signale de nouveau : un doublon est possible, pas un oubli.
- `unversioned_conflicts` n’est pas vidé à l’acquittement, car les instances déjà démarrées en ont besoin pour leur propre fusion.
- Un second trigger (`track_agent_version_unreported`) garde les noms non signalés quand une nouvelle écriture sans version suit une requête SQL ou une instance qui ne connaît pas encore l’acquittement.

Les conflits déjà présents en base lors de la migration sont signalés une fois. Une écriture sans version et sans conflit n’est pas signalée au démarrage : la copie chargée la contient déjà.

### Reconnaître une valeur ancienne

La migration `202612290003_agent_writers` remplace la copie de référence unique (`unversioned_data`). Avec une seule copie, une ancienne instance C était comparée à ce qu’une autre ancienne instance B venait d’écrire. Les valeurs anciennes de C passaient alors pour des modifications et effaçaient celles de B sans signalement.

- **Une copie par instance** (`agent_writer_copies`). L’instance est identifiée par `application_name` et l’adresse IP de sa connexion. Chaque conteneur a la sienne et se connecte directement à Postgres. Un champ identique à sa dernière copie n’a pas été modifié.
- **Un historique des valeurs remplacées** (`agent_past_values`). Il sert à la première écriture d’une instance, ou à toutes ses écritures si elle n’est pas identifiable (socket ou adresse locale). Une valeur que le champ a déjà eue est considérée comme ancienne : la valeur en base est conservée.
- **Redémarrage sous la même adresse.** Une valeur que la base n’a remplacée qu’après la dernière copie de l’instance est aussi considérée comme ancienne.

**Le doute est signalé.** Sans copie de référence, tout champ différent de la base et ayant déjà changé est noté dans `unversioned_conflicts`, quelle que soit la valeur retenue. Un retour volontaire à une ancienne valeur peut donc être écarté lors de cette première écriture, mais jamais en silence.

Seules des empreintes MD5 sont stockées, jamais les valeurs. L’historique couvre environ 2000 versions par agent. Au-delà, une marque `*` remplace les valeurs purgées : une valeur plus ancienne n’est plus reconnue et l’emporte, mais elle est signalée. Il en va de même pour les écritures antérieures à cette migration.

La comparaison ne s’applique qu’aux sessions dont `application_name` commence par `pulsarteam-api`. Une correction SQL manuelle est prise telle quelle.

Limites pendant cette transition : une ancienne instance ne voit pas les changements des nouvelles, et peut recréer un agent supprimé. Une compaction faite par elle en même temps qu’un ajout ailleurs peut laisser des messages en double. Si un pooler de connexions (PgBouncer par exemple) est placé devant Postgres, les anciennes instances d’un même environnement partagent son adresse et ne sont plus distinguées : `agent_writer()` doit alors renvoyer `NULL`. Les instances qui utilisent déjà `version` font leur fusion dans le code de l’API et doivent toutes recevoir le correctif.

## Règle pour la suite

Toute nouvelle requête SQL qui modifie `agents` doit contenir `version = version + 1`, migrations comprises.

## Alternatives écartées

- **Mises à jour ciblées par champ** : il faudrait reprendre une quarantaine d’appels, et les ajouts dans les listes resteraient à fusionner.
- **Verrou par agent** : il protège l’écriture, mais pas contre une copie déjà ancienne.
- **Ne plus garder les agents en mémoire** : c’est la cible à long terme, avec une réécriture bien plus large.

## Reste à faire

- Une fois la production et la QA à jour, supprimer par migration `agent_writer_copies`, `agent_past_values`, `unversioned_version`, `unversioned_conflicts`, `unversioned_reported`, le trigger `track_agent_version_unreported` et la partie correspondante de `track_agent_version`.
- Avant plusieurs réplicas permanents : partager les verrous de chat, les streams et les signaux de tâches. Diffuser aussi les changements d’agents (par exemple avec `LISTEN/NOTIFY`), y compris les agents créés ailleurs, qui ne sont chargés qu’au démarrage.
