# Écritures concurrentes sur les agents

Décision du 29 décembre 2026

## Problème

Chaque instance de l’API garde ses agents en mémoire. `saveAgent` réécrivait tout le JSON de l’agent : une instance dont la copie était ancienne effaçait les changements des autres. Le cas est reproduit par `agentConcurrentWrites.test.ts`. Il ne se limite pas aux déploiements (`start-first`) : la production et la QA partagent la base en permanence.

## Écritures recensées

| Appelant de `saveAgent`                                    | Champs concernés                                                                    |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `agentManager/crud.ts`                                     | réglages, `ownerId`, `boardId`, `credentials`, `mcpAuth`, `project`, lots, création |
| `agentManager/chat.ts`                                     | `conversationHistory`, `metrics`, `runnerSessions`                                  |
| `agentManager/conversation.ts`, `compaction.ts`            | `conversationHistory`, `runnerSessions`, `loadedSkills`, `projectContexts`          |
| `agentManager/actionLogs.ts`                               | `actionLogs`                                                                        |
| `agentManager/agentFeatures.ts`                            | `ragDocuments`, `skills`, `mcpServers`                                              |
| `agentManager/status.ts`                                   | `status`, `currentTask`, `currentThinking`                                          |
| `agentManager/tasks.ts`, `tools.ts`, `tools/handlers.ts`   | `project`, `projectChangedAt`, plan de tâche                                        |
| `workflow/actionExecutor.ts`, `execution/taskPlacement.ts` | `project`, `projectChangedAt`, `runnerNode`                                         |
| `security/externalRunProfile.ts`                           | `securityProfile`, remise à zéro de la conversation                                 |

Autres écritures de la table : `deleteAgentFromDb`, les migrations (`removeLegacyDefaultBoards` compris) et les clés étrangères `ON DELETE SET NULL` sur `owner_id` et `board_id`.

## Décision

**Écriture conditionnelle.** La colonne `agents.version` augmente à chaque écriture. `saveAgent` n’écrit que si la version est celle qu’il connaît. Sinon il relit la ligne, fusionne et recommence. Les écritures d’un même agent dans un même processus sont mises en file. Celles qui attendent sont regroupées. Le dernier état commun est gardé en mémoire sous forme de texte JSON, soit une copie de plus par agent.

**Fusion à trois voies** (`database/agentMerge.ts`) entre la copie locale, la ligne en base et le dernier état commun :

| Cas                                                             | Résultat                                                                       |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Champ modifié d’un seul côté                                    | cette modification est gardée                                                  |
| Même champ simple modifié des deux côtés                        | **la dernière écriture gagne**, et le conflit est signalé                      |
| Listes (historique, journaux, documents, plugins, serveurs MCP) | les ajouts et les retraits des deux côtés s’appliquent                         |
| Dictionnaires (`credentials`, `mcpAuth`, permissions…)          | fusion clé par clé, dernière écriture gagnante sur une même clé                |
| `metrics`                                                       | les deux incréments s’additionnent                                             |
| `status`, `currentTask`, `currentThinking`, champs `_*`         | état propre au processus : la valeur locale reste, sans signalement            |
| Agent supprimé ailleurs                                         | il n’est pas recréé : `saveAgent` renvoie `false` et l’agent quitte la mémoire |

**La conversation n’est jamais mélangée** entre deux dépôts ni entre un contexte externe confiné et un contexte normal. Si `project` ou `securityProfile` diffère, un seul côté est gardé en entier : celui qui a fait le changement, ou le local si les deux en ont fait un. Les messages de l’autre côté sont rangés dans `projectContexts` sous leur dépôt. Quand c’est impossible (changement de profil de sécurité), leur abandon est signalé.

**Rafraîchissement.** La fusion modifie l’objet en mémoire avant la nouvelle écriture. L’interface reçoit `agent:updated`. Une instance sans conflit relit aussi la ligne avant de lancer une tâche (`refreshAgent`), pour ne pas partir d’un dépôt, d’un nœud ou d’un profil de sécurité périmé. En dehors de ces deux moments, une copie peut rester ancienne. Elle ne peut plus écraser la base.

**Signalement.** Un conflit laisse un avertissement `[AgentSync]` dans les logs et une entrée dans le journal d’actions de l’agent. Seuls les noms des champs sont écrits, jamais leurs valeurs.

## Ancienne version de l’API

Elle continue d’écrire sans connaître `version`. Un trigger la reconnaît à ce que `version` n’a pas changé, puis :

1. incrémente la version, ce qui rend l’écriture visible aux nouvelles instances ;
2. compare le JSON reçu à la dernière copie complète écrite par une ancienne instance (`unversioned_data`). Un champ identique n’a pas été touché par elle : la valeur plus récente est conservée ;
3. note dans `unversioned_conflicts` les champs modifiés des deux côtés. L’ancienne version gagne, et la prochaine instance à jour qui relit la ligne le signale. Elle récupère aussi les éléments de liste qu’elle avait ajoutés.

La comparaison ne s’applique qu’aux sessions dont `application_name` commence par `pulsarteam-api`. Une correction SQL manuelle est prise telle quelle.

Limites pendant cette transition : une ancienne instance ne voit pas les changements des nouvelles, et peut recréer un agent supprimé. Une compaction faite par elle en même temps qu’un ajout ailleurs peut laisser des messages en double.

## Règle pour la suite

Toute nouvelle requête SQL qui modifie `agents` doit contenir `version = version + 1`, migrations comprises.

## Alternatives écartées

- **Mises à jour ciblées par champ** : il faudrait reprendre une quarantaine d’appels, et les ajouts dans les listes resteraient à fusionner.
- **Verrou par agent** : il protège l’écriture, mais pas contre une copie déjà ancienne.
- **Ne plus garder les agents en mémoire** : c’est la cible à long terme, avec une réécriture bien plus large.

## Reste à faire

- Une fois la production et la QA à jour, supprimer par migration `unversioned_data`, `unversioned_version`, `unversioned_conflicts` et la partie correspondante du trigger.
- Avant plusieurs réplicas permanents : partager les verrous de chat, les streams et les signaux de tâches. Diffuser aussi les changements d’agents (par exemple avec `LISTEN/NOTIFY`), y compris les agents créés ailleurs, qui ne sont chargés qu’au démarrage.
