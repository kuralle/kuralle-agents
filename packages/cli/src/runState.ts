import { readProceduresState, type Runtime } from '@kuralle-agents/core';

export interface AgentRunState {
  activeProcedures?: string[];
  runEpoch?: number;
  roles: string[];
}

/** Read procedure state + message roles from the public runtime stores (CLI-internal). */
export async function readAgentRunState(
  runtime: Runtime,
  sessionId: string,
): Promise<AgentRunState> {
  const s = await runtime.getSession(sessionId);
  const runState = s ? await runtime.getRunStore(sessionId).getRunState(sessionId) : null;
  const procedures = runState ? readProceduresState(runState.state) : {};
  const activeProcedures = Object.values(procedures)
    .filter((p) => !p.completed)
    .map((p) => p.id);
  return {
    ...(activeProcedures.length ? { activeProcedures } : {}),
    runEpoch: runState?.runEpoch,
    roles: (s?.messages ?? []).map((m) => m.role),
  };
}
