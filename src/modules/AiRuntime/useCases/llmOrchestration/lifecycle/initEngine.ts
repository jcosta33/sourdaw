import { logger } from '#/infra/logger/appLogger';

import { createAiRuntimeError } from '../../../errors/AiRuntimeError';
import { isLocalModelRefusalError } from '../../../errors/LocalModelRefusalError';
import { type AiBackend } from '../../../models/LlmOrchestrationTypes';
import { getActiveModelId } from '../../../repositories/webLlm/getActiveModelId';
import { initWebLlmEngine } from '../../../repositories/webLlm/initWebLlmEngine';
import { answeringStatus } from '../../../stores/answeringStatus';
import { engineInitializationState } from '../../../stores/engineInitializationState';
import { type LlmEngineStatus } from '../../../stores/llmStatusStore';
import { getBackendChain } from '../backendResolution/getBackendChain';

type InitializationFailure = { status: LlmEngineStatus; thrownMessage: string };

/** A refusal keeps its own sentence and type, so a surface can still name what this machine cannot run. */
function describeInitializationFailure(lastError: Error | null): InitializationFailure {
    const thrownMessage = `AI engine failed to load: ${lastError?.message ?? 'Unknown initialization failure'}`;
    if (isLocalModelRefusalError(lastError)) {
        return { thrownMessage, status: { state: 'error', message: lastError.message, refusal: lastError.refusal } };
    }
    return { thrownMessage, status: { state: 'error', message: thrownMessage } };
}

/**
 * Initialize the selected backend plan. Explicit preferences contain one
 * backend; automatic mode may contain ordered fallbacks.
 */
type InitEngineOptions = {
    webLlmDownloadConsent?: boolean;
};

export async function initEngine(modelId?: string, options: InitEngineOptions = {}): Promise<AiBackend> {
    const controller = engineInitializationState.begin();
    const backends = getBackendChain();

    try {
        if (backends.length === 0) {
            answeringStatus.publishEngineStatus({ state: 'error', message: 'No AI backend available' });
            throw createAiRuntimeError(
                'No AI backend available. Configure a hosted provider in the desktop app or use a WebGPU-capable browser.'
            );
        }

        let lastError: Error | null = null;

        for (const backend of backends) {
            answeringStatus.publishEngineStatus({
                state: 'loading',
                progress: 0,
                text: `Starting ${backend} engine...`,
            });
            try {
                if (backend === 'webllm') {
                    await initWebLlmEngine(modelId, {
                        downloadConsent: options.webLlmDownloadConsent,
                        signal: controller.signal,
                    });
                    if (controller.signal.aborted) {
                        return 'none';
                    }
                    answeringStatus.publishEngineStatus({
                        state: 'ready',
                        backend: 'webllm',
                        modelId: getActiveModelId(),
                    });
                    return 'webllm';
                }

                if (controller.signal.aborted) {
                    return 'none';
                }
                answeringStatus.publishEngineStatus({ state: 'idle' });
                return 'cloud';
            } catch (error) {
                if (controller.signal.aborted) {
                    return 'none';
                }
                lastError = error instanceof Error ? error : new Error(String(error));
                logger.warn(`[AI Engine] ${backend} backend failed: ${lastError.message}`);
            }
        }

        const failure = describeInitializationFailure(lastError);
        answeringStatus.publishEngineStatus(failure.status);
        throw createAiRuntimeError(failure.thrownMessage);
    } finally {
        engineInitializationState.finish(controller);
    }
}
