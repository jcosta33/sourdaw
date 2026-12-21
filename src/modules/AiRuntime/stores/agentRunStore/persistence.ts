import { createStore } from '#/infra/store/createStore';

import { AGENT_RUN_RETENTION_POLICY } from '../../models/AgentRetentionPolicy';
import { createAgentRunLocalStorage } from '../agentRunLocalStorage';

import {
    createEmptyAgentRunState,
    MAX_PENDING_EFFECT_RECOVERIES,
    MAX_PREPARED_STEM_IMPORT_RECOVERIES,
} from './readPrimitives';
import { applyAgentRunRetention } from './retention';
import { sanitizeAgentRunState } from './sanitizeAgentRunState';

import type { AgentRunState } from '../../models/AgentRun';

export const agentRunStore = createStore<AgentRunState>({
    initialData: createEmptyAgentRunState(),
    storage: createAgentRunLocalStorage(),
    sanitize: sanitizeAgentRunState,
});

/**
 * The current state for a writer to derive the next one from. Everything but the runs is a copy;
 * the runs are the store's own frozen objects in a fresh array, so a writer replaces a run rather
 * than changing it.
 */
export function readAgentRunState(): AgentRunState {
    const state = agentRunStore.value ?? createEmptyAgentRunState();
    return { ...structuredClone({ ...state, runs: [] }), runs: [...state.runs] };
}

/** Refuses a write whose recovery ledgers hold more entries than storage keeps. */
export function assertRecoveryLedgersFit(state: AgentRunState): void {
    if ((state.pendingEffectRecoveryLedger ?? []).length > MAX_PENDING_EFFECT_RECOVERIES) {
        throw new Error('Agent run pending-effect recovery ledger reached its persistent capacity');
    }
    if ((state.preparedStemImportRecoveryLedger ?? []).length > MAX_PREPARED_STEM_IMPORT_RECOVERIES) {
        throw new Error('Agent run prepared-stem recovery ledger reached its persistent capacity');
    }
}

export function persistAgentRunState(state: AgentRunState, now: number = Date.now()): void {
    assertRecoveryLedgersFit(state);
    const requestedPreparedStemRecoveries = state.preparedStemImportRecoveryLedger ?? [];
    const retainedState = applyAgentRunRetention(state, now);
    const boundedState = {
        ...retainedState,
        runs: retainedState.runs.slice(-AGENT_RUN_RETENTION_POLICY.maxCount),
    };
    const sanitizedState = sanitizeAgentRunState(boundedState);
    if (sanitizedState.runs.length !== boundedState.runs.length) {
        throw new Error('Agent run state contains data outside the persistent schema bounds');
    }
    const requestedRecoveries = state.pendingEffectRecoveryLedger ?? [];
    const sanitizedRecoveries = sanitizedState.pendingEffectRecoveryLedger ?? [];
    if (requestedRecoveries.length > 0 && sanitizedRecoveries.length !== requestedRecoveries.length) {
        throw new Error('Agent run pending-effect recovery ledger reached its persistent capacity');
    }
    const sanitizedPreparedStemRecoveries = sanitizedState.preparedStemImportRecoveryLedger ?? [];
    if (
        requestedPreparedStemRecoveries.length > 0 &&
        sanitizedPreparedStemRecoveries.length !== requestedPreparedStemRecoveries.length
    ) {
        throw new Error('Agent run prepared-stem recovery ledger contains invalid or duplicate recovery capsules');
    }
    if (!agentRunStore.trySet(sanitizedState)) {
        throw new Error('Agent run state could not be persisted locally');
    }
}

export function resetAgentRunState(): void {
    // Clearing first lifts any write refusal the adapter holds (a read another tab interrupted,
    // a quarantined schema), so clearing history always succeeds.
    agentRunStore.clear();
    persistAgentRunState(createEmptyAgentRunState());
}
