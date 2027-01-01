import { MODEL_RELEASE_ADMISSION } from '#/infra/release/modelReleaseAdmission';

import { type AiBackendPreference } from '../../../models/LlmOrchestrationTypes';
import { aiBackendPreferenceStore } from '../../../stores/aiBackendPreferenceStore';
import { answeringStatus } from '../../../stores/answeringStatus';
import { stopGenerating } from '../../../stores/chatStore';
import { engineInitializationState } from '../../../stores/engineInitializationState';
import { type LlmEngineStatus, llmStatusStore } from '../../../stores/llmStatusStore';

function normalizeAiBackendPreference(preference: unknown): AiBackendPreference {
    if (preference === 'webllm') {
        return MODEL_RELEASE_ADMISSION.webLlm ? 'webllm' : 'auto';
    }
    return preference === 'cloud' ? preference : 'auto';
}

function isStatusStaleForPreference(
    status: LlmEngineStatus | null,
    normalizedPreference: AiBackendPreference,
    preferenceChanged: boolean
): boolean {
    if (status === null) {
        return false;
    }
    if (status.state === 'loading') {
        return preferenceChanged;
    }
    if (status.state !== 'ready') {
        return false;
    }
    if (status.backend === 'webllm' && !MODEL_RELEASE_ADMISSION.webLlm) {
        return true;
    }
    // Only the hosted preference routes to a hosted provider, so under any other its readiness is stale.
    if (status.backend === 'cloud') {
        return normalizedPreference !== 'cloud';
    }
    return normalizedPreference !== 'auto' && status.backend !== normalizedPreference;
}

export function setAiBackendPreference(preference: unknown): void {
    const normalizedPreference = normalizeAiBackendPreference(preference);
    // A turn answering shows `generating` while the engine's own status is the one it settles to.
    const answering = llmStatusStore.value?.state === 'generating';
    const status = answeringStatus.readEngineStatus();
    const preferenceChanged = aiBackendPreferenceStore.value !== normalizedPreference;
    if (normalizedPreference !== 'cloud') {
        answeringStatus.disownHostedAttempts();
    }
    if (answering) {
        stopGenerating();
    }
    if (preferenceChanged && status?.state === 'loading') {
        engineInitializationState.cancel();
    }
    aiBackendPreferenceStore.set(normalizedPreference);
    if (isStatusStaleForPreference(status, normalizedPreference, preferenceChanged)) {
        answeringStatus.publishEngineStatus({ state: 'idle' });
    }
}
