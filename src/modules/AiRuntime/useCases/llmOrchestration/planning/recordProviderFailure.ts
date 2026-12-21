import { isAiRuntimeConfigurationChangedError } from '../../../errors/AiRuntimeConfigurationChangedError';
import { snapshotHostedAiHttpStatus } from '../../../errors/HostedAiHttpStatusError';
import { isHostedToolCallingProtocolError } from '../../../errors/HostedToolCallingProtocolError';
import { isLocalModelDownloadRequiredError } from '../../../errors/LocalModelDownloadRequiredError';
import {
    createModelProviderFailureError,
    isModelProviderFailureError,
    type ModelProviderFailureError,
} from '../../../errors/ModelProviderFailureError';
import { isProviderAttemptAdmissionError } from '../../../errors/ProviderAttemptAdmissionError';
import { createToolPlanningAbortError } from '../../../errors/ToolPlanningAbortError';
import { isToolPlanningRejectedError } from '../../../errors/ToolPlanningRejectedError';
import { type HostedToolPlanUsage } from '../../../models/HostedToolPlanUsage';
import { type RunnableAiBackend } from '../../../models/LlmOrchestrationTypes';
import { type ModelProviderResult } from '../../../models/ModelProviderProtocol';
import { aiBackendPreferenceStore } from '../../../stores/aiBackendPreferenceStore';
import { answeringStatus } from '../../../stores/answeringStatus';
import { hostedAiHttpFailure } from '../hostedAiHttpFailure';
import { preSessionProviderResult } from '../preSessionProviderResult';

import {
    type BackendAttemptResult,
    type ProviderAttemptState,
    type ProviderStreamWriter,
    type ToolPlanningTurn,
} from './toolPlanningTypes';

function recordProviderReportedUsage(providerSource: ProviderStreamWriter, usage: HostedToolPlanUsage): void {
    providerSource.push({
        type: 'usage',
        mode: 'final',
        usage: {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cachedInputTokens: usage.cacheReadInputTokens,
            cacheWriteInputTokens: usage.cacheWriteInputTokens,
            reasoningTokens: usage.reasoningTokens,
        },
        provenance: 'provider-reported',
    });
}

/** The download-required error escapes the chain as itself, so the planner can name its remedy. */
function readChainAttemptFailure(error: unknown, normalizedAttemptError: Error | null): Error {
    if (isLocalModelDownloadRequiredError(error)) {
        return error;
    }
    if (normalizedAttemptError !== null) {
        return normalizedAttemptError;
    }
    return error instanceof Error ? error : new Error(String(error));
}

function finishTerminalRejectedProviderTurn(
    providerSource: ProviderStreamWriter,
    rejectionUsage: HostedToolPlanUsage | null
): ModelProviderResult {
    // A rejected turn can still be a provider answer the provider billed for
    // (a refusal, prose with no tool call); attribute that usage the same way
    // a completed turn does, before the terminal `finish` closes the stream.
    if (rejectionUsage) {
        recordProviderReportedUsage(providerSource, rejectionUsage);
    }
    return providerSource.finish({
        reason: 'error',
        failure: {
            code: 'tool-planning-rejected',
            retryable: false,
            safeMessage: 'The model provider rejected tool planning.',
        },
    });
}

function finishProtocolOrProviderFailure(input: {
    providerSource: ProviderStreamWriter;
    error: unknown;
    protocolUsage: HostedToolPlanUsage | null;
    normalizedProviderFailure: ModelProviderFailureError | null;
}): ModelProviderResult {
    if (input.protocolUsage !== null) {
        recordProviderReportedUsage(input.providerSource, input.protocolUsage);
    }
    if (input.normalizedProviderFailure !== null) {
        return input.providerSource.finish({
            reason: 'error',
            failure: {
                code: input.normalizedProviderFailure.code,
                retryable: input.normalizedProviderFailure.retryable,
                safeMessage: input.normalizedProviderFailure.message,
            },
        });
    }
    const httpStatus = snapshotHostedAiHttpStatus(input.error);
    if (httpStatus !== null) {
        return input.providerSource.finish({
            reason: 'error',
            failure: hostedAiHttpFailure(httpStatus),
        });
    }
    return input.providerSource.finish({
        reason: 'error',
        failure: {
            code: 'provider-attempt-failed',
            retryable: true,
            safeMessage: 'The model provider request failed.',
        },
    });
}

function readFailedProviderSessionResult(input: {
    providerSource: ProviderStreamWriter;
    error: unknown;
    isTerminalModelRejection: boolean;
    isExplicitAbort: boolean;
    signalAborted: boolean;
    protocolUsage: HostedToolPlanUsage | null;
    rejectionUsage: HostedToolPlanUsage | null;
    normalizedProviderFailure: ModelProviderFailureError | null;
}): ModelProviderResult {
    if (isAiRuntimeConfigurationChangedError(input.error) || input.isExplicitAbort || input.signalAborted) {
        return input.providerSource.finish({ reason: 'cancelled' });
    }
    if (input.isTerminalModelRejection) {
        return finishTerminalRejectedProviderTurn(input.providerSource, input.rejectionUsage);
    }
    return finishProtocolOrProviderFailure({
        providerSource: input.providerSource,
        error: input.error,
        protocolUsage: input.protocolUsage,
        normalizedProviderFailure: input.normalizedProviderFailure,
    });
}

function isTurnAborted(turn: ToolPlanningTurn): boolean {
    return turn.signal?.aborted === true;
}

function recordFailedProviderResult(input: {
    turn: ToolPlanningTurn;
    state: ProviderAttemptState;
    error: unknown;
    isTerminalModelRejection: boolean;
    isExplicitAbort: boolean;
}): Error | null {
    const { turn, state, error } = input;
    const providerSession = state.providerSession;
    const providerSource = state.providerSource;
    if (providerSession !== null && providerSource !== null && !state.providerSessionSettled) {
        const failedResult = readFailedProviderSessionResult({
            providerSource,
            error,
            isTerminalModelRejection: input.isTerminalModelRejection,
            isExplicitAbort: input.isExplicitAbort,
            signalAborted: isTurnAborted(turn),
            protocolUsage: isHostedToolCallingProtocolError(error) ? error.usage : null,
            rejectionUsage: isToolPlanningRejectedError(error) ? error.usage : null,
            normalizedProviderFailure: isModelProviderFailureError(error) ? error : null,
        });
        turn.reportProviderResult(failedResult);
        if (failedResult.failure !== null) {
            return createModelProviderFailureError(failedResult.failure, error);
        }
        return null;
    }
    const admittedAttempt = state.admittedAttempt;
    if (admittedAttempt !== null) {
        const failedResult = preSessionProviderResult({
            attempt: admittedAttempt,
            error,
            cancelled: input.isExplicitAbort || isTurnAborted(turn),
        });
        turn.reportProviderResult(failedResult);
        if (failedResult.failure !== null) {
            return createModelProviderFailureError(failedResult.failure, error);
        }
    }
    return null;
}

function settleAbortedAttemptStatus(turn: ToolPlanningTurn): void {
    // The engine as it settled outside any answering attempt, never another turn's answer.
    const engineStatus = answeringStatus.readSettled();
    const currentPreference = aiBackendPreferenceStore.value ?? 'auto';
    const engineBackendFailed = engineStatus?.state === 'ready' && turn.failedBackends.has(engineStatus.backend);
    const preferenceChangedBackend =
        currentPreference !== 'auto' && engineStatus?.state === 'ready' && engineStatus.backend !== currentPreference;
    answeringStatus.settle(
        turn.answeringTurn,
        engineBackendFailed || preferenceChangedBackend ? { state: 'idle' } : engineStatus
    );
}

export function recordProviderFailure(input: {
    turn: ToolPlanningTurn;
    backend: RunnableAiBackend;
    state: ProviderAttemptState;
    error: unknown;
}): BackendAttemptResult {
    const { turn, backend, state, error } = input;
    const isTerminalModelRejection = isToolPlanningRejectedError(error);
    const isAdmissionRejection = isProviderAttemptAdmissionError(error);
    const isExplicitAbort = error instanceof Error && error.name === 'AbortError';
    const normalizedAttemptError = recordFailedProviderResult({
        turn,
        state,
        error,
        isTerminalModelRejection,
        isExplicitAbort,
    });
    if (isAiRuntimeConfigurationChangedError(error)) {
        answeringStatus.settle(turn.answeringTurn, { state: 'idle' });
        throw error;
    }
    if (!isTerminalModelRejection && !isExplicitAbort) {
        turn.failedBackends.add(backend);
    }
    if (turn.signal?.aborted) {
        settleAbortedAttemptStatus(turn);
        throw createToolPlanningAbortError();
    }
    if (isTerminalModelRejection || isAdmissionRejection) {
        // Admission can refuse before the local engine loads; a model rejection implies it loaded.
        turn.settleRefusedAttempt(backend);
        return { kind: 'outcome', outcome: { status: 'rejected', reason: error.message } };
    }
    return { kind: 'failed', error: readChainAttemptFailure(error, normalizedAttemptError) };
}
