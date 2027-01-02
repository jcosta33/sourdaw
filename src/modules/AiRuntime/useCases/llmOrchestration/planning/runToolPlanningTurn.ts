import { isLocalModelDownloadRequiredError } from '../../../errors/LocalModelDownloadRequiredError';
import { NoAiBackendError } from '../../../errors/NoAiBackendError';
import { ProviderAttemptAdmissionError } from '../../../errors/ProviderAttemptAdmissionError';
import { createToolPlanningAbortError } from '../../../errors/ToolPlanningAbortError';
import { type RunnableAiBackend } from '../../../models/LlmOrchestrationTypes';
import { type ModelProviderName, type ModelProviderResult } from '../../../models/ModelProviderProtocol';
import { AUTO_TOOL_CHOICE } from '../../../repositories/cloudLlm/cloudInference/hostedToolPlan';
import { getCloudProviderInfo } from '../../../repositories/cloudLlm/getCloudProviderInfo';
import { getActiveModelId } from '../../../repositories/webLlm/getActiveModelId';
import { isWebLlmLoaded } from '../../../repositories/webLlm/isWebLlmLoaded';
import { answeringStatus } from '../../../stores/answeringStatus';
import { type ToolPlanningOutcome } from '../../../transformers/toolCallParser';
import { describeNoAiBackendRemedy } from '../../describeNoAiBackendRemedy';
import { getBackendChain } from '../backendResolution/getBackendChain';
import { readAnsweringStatus } from '../readAnsweringStatus';

import { completeProviderTurn } from './completeProviderTurn';
import { prepareProviderTurnRequest } from './prepareProviderTurnRequest';
import { recordProviderFailure } from './recordProviderFailure';
import {
    type BackendAttemptResult,
    type ProviderAttemptState,
    type ToolPlanningTurn,
    type ToolPlanningTurnInput,
} from './toolPlanningTypes';

function getBackendModelId(backend: RunnableAiBackend): string {
    if (backend === 'cloud') {
        return getCloudProviderInfo()?.model ?? 'cloud';
    }
    return getActiveModelId();
}

function getProviderName(backend: RunnableAiBackend): ModelProviderName {
    if (backend === 'webllm') {
        return backend;
    }
    return getCloudProviderInfo()?.provider ?? 'openai-compatible';
}

function reportProviderResult(turn: ToolPlanningTurn, result: ModelProviderResult): void {
    try {
        turn.onProviderResult?.(result);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        turn.logger.warn(`[AI Engine] Provider result observer failed: ${message}`);
    }
}

function settleReady(turn: ToolPlanningTurn, backend: RunnableAiBackend): void {
    answeringStatus.settle(turn.answeringTurn, {
        state: 'ready',
        backend,
        modelId: getBackendModelId(backend),
    });
}

/** A request refused before the engine loaded leaves the engine as it was. */
function settleRefusedAttempt(turn: ToolPlanningTurn, backend: RunnableAiBackend): void {
    if (backend !== 'webllm' || isWebLlmLoaded()) {
        settleReady(turn, backend);
        return;
    }
    answeringStatus.settle(turn.answeringTurn, answeringStatus.readSettled());
}

function readChainFailureStatusMessage(lastError: Error | null, readonly: boolean): string {
    if (isLocalModelDownloadRequiredError(lastError)) {
        return describeNoAiBackendRemedy({ readonly });
    }
    return lastError?.message ?? 'All backends failed';
}

function createToolPlanningTurn(input: ToolPlanningTurnInput): ToolPlanningTurn {
    const [
        systemPrompt,
        userMessage,
        toolSchemas,
        signal,
        toolSelectionPrompt = userMessage,
        onProviderResult,
        streamIdentity,
        onProviderAttempt,
        directive = AUTO_TOOL_CHOICE,
        hostedTurn,
        localUserMessage = userMessage,
        localWorkflowGrounding,
    ] = input.args;
    const turn: ToolPlanningTurn = {
        logger: input.logger,
        answeringTurn: input.answeringTurn,
        systemPrompt,
        userMessage,
        toolSchemas,
        signal,
        toolSelectionPrompt,
        onProviderResult,
        streamIdentity,
        onProviderAttempt,
        directive,
        hostedTurn,
        localUserMessage,
        localWorkflowGrounding,
        failedBackends: new Set(),
        waitForInference,
        reportProviderResult: (result) => reportProviderResult(turn, result),
        readBackendModelId: getBackendModelId,
        readProviderName: getProviderName,
        settleReady: (backend) => settleReady(turn, backend),
        settleRefusedAttempt: (backend) => settleRefusedAttempt(turn, backend),
    };
    return turn;
}

function waitForInference<TResult>(inference: Promise<TResult>, signal?: AbortSignal): Promise<TResult> {
    if (!signal) {
        return inference;
    }
    if (signal.aborted) {
        throw createToolPlanningAbortError();
    }
    const activeSignal = signal;

    return new Promise<TResult>((resolve, reject) => {
        function onAbort(): void {
            // Let an already-settled inference promise win this race.
            queueMicrotask(() => {
                reject(createToolPlanningAbortError());
            });
        }

        async function settleInference(): Promise<void> {
            try {
                const result = await inference;
                activeSignal.removeEventListener('abort', onAbort);
                resolve(result);
            } catch (error) {
                activeSignal.removeEventListener('abort', onAbort);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        }

        activeSignal.addEventListener('abort', onAbort, { once: true });
        void settleInference();
    });
}

async function runBackendTurnAttempt(
    turn: ToolPlanningTurn,
    backend: RunnableAiBackend
): Promise<BackendAttemptResult> {
    const state: ProviderAttemptState = {
        admittedAttempt: null,
        providerSession: null,
        providerSource: null,
        providerSessionSettled: false,
        cloudToolPlan: null,
    };
    try {
        if (turn.signal?.aborted) {
            throw createToolPlanningAbortError();
        }
        if (backend === 'webllm' && turn.hostedTurn?.localReceiptContextComplete === false) {
            throw new ProviderAttemptAdmissionError(
                'Application tool receipts exceeded the bounded text context budget.'
            );
        }
        const prepared = prepareProviderTurnRequest({ turn, backend, state });
        if (prepared.kind === 'rejected') {
            turn.settleRefusedAttempt(backend);
            return { kind: 'outcome', outcome: { status: 'rejected', reason: prepared.reason } };
        }
        const outcome = await completeProviderTurn({
            turn,
            backend,
            state,
            prepared: prepared.prepared,
        });
        return { kind: 'outcome', outcome };
    } catch (error) {
        return recordProviderFailure({ turn, backend, state, error });
    }
}

export async function runToolPlanningTurn(input: ToolPlanningTurnInput): Promise<ToolPlanningOutcome> {
    const turn = createToolPlanningTurn(input);
    const chain = getBackendChain({ operation: 'tools', modality: 'text', streaming: false });
    if (turn.signal?.aborted) {
        throw createToolPlanningAbortError();
    }
    if (chain.length === 0) {
        throw new NoAiBackendError();
    }
    let lastError: Error | null = null;
    for (const backend of chain) {
        answeringStatus.publish(turn.answeringTurn, readAnsweringStatus(backend));
        const result = await runBackendTurnAttempt(turn, backend);
        if (result.kind === 'outcome') {
            return result.outcome;
        }
        lastError = result.error;
        turn.logger.warn(`[AI Engine] Backend "${backend}" failed: ${lastError.message}. Trying next...`);
    }
    answeringStatus.settle(turn.answeringTurn, {
        state: 'error',
        message: readChainFailureStatusMessage(lastError, turn.hostedTurn?.readonlyAnswer === true),
    });
    throw lastError ?? new Error('All AI backends failed');
}
