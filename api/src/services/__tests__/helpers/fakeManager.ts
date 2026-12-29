import type { AgentManager } from '../../agentManager/index.js';
import type { LiveAgent } from '../../agentManager/types.js';

// The mixin methods declare `this: AgentManager`. A unit test builds only the
// few members its scenario reads; these two functions are the one place where
// such a partial fake is presented as the full type.

export function asManager(fake: object): AgentManager {
  return fake as AgentManager;
}

export function asAgent(fake: object): LiveAgent {
  return fake as LiveAgent;
}
