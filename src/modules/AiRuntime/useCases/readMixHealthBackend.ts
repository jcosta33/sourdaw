import { createAiRuntimeError } from '../errors/AiRuntimeError';
import { getLlmEngine } from '../repositories/webLlm/getLlmEngine';

import { resolveBackend } from './llmOrchestration/backendResolution/helpers';

const MIX_HEALTH_NEEDS_MODEL_MESSAGE =
    'Mix Health needs an AI model. Load the local WebLLM model in Settings > AI, or select the hosted provider there to send this analysis remotely.';

/**
 * Mix Health sends track names and measurements, so it reaches a hosted provider only when
 * the user selected one. Under Automatic it runs on an already-loaded local model and
 * otherwise fails closed; opening the dialog never starts a model download.
 */
export function readMixHealthBackend(): 'cloud' | 'webllm' {
    const backend = resolveBackend();
    if (backend === 'cloud') {
        return 'cloud';
    }
    if (backend === 'webllm' && getLlmEngine() !== null) {
        return 'webllm';
    }
    throw createAiRuntimeError(MIX_HEALTH_NEEDS_MODEL_MESSAGE);
}
