import { beforeEach, describe, expect, it, vi } from 'vitest';

import { aiBackendPreferenceStore } from '../../../../stores/aiBackendPreferenceStore';
import { answeringStatus } from '../../../../stores/answeringStatus';
import { setActiveAborter } from '../../../../stores/chatStore';
import { type LlmEngineStatus, llmStatusStore } from '../../../../stores/llmStatusStore';
import { setAiBackendPreference } from '../setAiBackendPreference';

const mocks = vi.hoisted(() => ({
    admission: { webLlm: true },
}));

vi.mock('#/infra/release/modelReleaseAdmission', () => ({
    MODEL_RELEASE_ADMISSION: mocks.admission,
}));

describe('setAiBackendPreference', () => {
    beforeEach(() => {
        mocks.admission.webLlm = true;
        aiBackendPreferenceStore.set('auto');
        setActiveAborter(null);
        answeringStatus.clear();
        llmStatusStore.set({ state: 'idle' });
    });

    it('keeps the answering status showing and settles to idle when a turn answers', () => {
        const generating: LlmEngineStatus = {
            state: 'generating',
            backend: 'cloud',
            provider: 'anthropic',
            modelId: 'hosted-model',
        };
        const ready: LlmEngineStatus = { state: 'ready', backend: 'cloud', modelId: 'hosted-model' };
        llmStatusStore.set(ready);
        const turn = answeringStatus.openTurn();
        answeringStatus.publish(turn, generating);

        setAiBackendPreference('webllm');

        expect(llmStatusStore.value).toEqual(generating);

        answeringStatus.settle(turn, ready);

        expect(llmStatusStore.value).toEqual({ state: 'idle' });
    });

    it('keeps the engine ready when a preference the loaded backend satisfies stops an answering turn', () => {
        const generating: LlmEngineStatus = { state: 'generating', backend: 'webllm', modelId: 'local-model' };
        const ready: LlmEngineStatus = { state: 'ready', backend: 'webllm', modelId: 'local-model' };
        llmStatusStore.set(ready);
        const turn = answeringStatus.openTurn();
        answeringStatus.publish(turn, generating);

        setAiBackendPreference('webllm');

        expect(llmStatusStore.value).toEqual(generating);

        answeringStatus.settle(turn, answeringStatus.readSettled());

        expect(llmStatusStore.value).toEqual(ready);
    });

    it('cancels an engine load a turn is waiting on when the preference changes', () => {
        const generating: LlmEngineStatus = { state: 'generating', backend: 'webllm', modelId: 'local-model' };
        llmStatusStore.set({ state: 'ready', backend: 'webllm', modelId: 'local-model' });
        const turn = answeringStatus.openTurn();
        answeringStatus.publish(turn, generating);
        answeringStatus.publishEngineStatus({ state: 'loading', progress: 0.5, text: 'Loading AI engine...' });

        setAiBackendPreference('cloud');

        expect(llmStatusStore.value).toEqual(generating);
        answeringStatus.settle(turn, { state: 'error', message: 'x' });
        expect(llmStatusStore.value).toEqual({ state: 'idle' });
    });

    it('migrates a retired saved preference to automatic mode and keeps a ready browser engine', () => {
        llmStatusStore.set({ state: 'ready', backend: 'webllm', modelId: 'browser-model' });

        setAiBackendPreference('retired-local-provider');

        expect(aiBackendPreferenceStore.value).toBe('auto');
        expect(llmStatusStore.value).toEqual({ state: 'ready', backend: 'webllm', modelId: 'browser-model' });
    });

    it('persists the selected browser backend from idle', () => {
        setAiBackendPreference('webllm');

        expect(aiBackendPreferenceStore.value).toBe('webllm');
        expect(llmStatusStore.value).toEqual({ state: 'idle' });
    });

    it('preserves compatible browser backend readiness', () => {
        llmStatusStore.set({ state: 'ready', backend: 'webllm', modelId: 'browser-model' });

        setAiBackendPreference('webllm');

        expect(aiBackendPreferenceStore.value).toBe('webllm');
        expect(llmStatusStore.value).toEqual({ state: 'ready', backend: 'webllm', modelId: 'browser-model' });
    });

    it('fails closed when a stored WebLLM preference is no longer admitted', () => {
        mocks.admission.webLlm = false;
        llmStatusStore.set({ state: 'ready', backend: 'webllm', modelId: 'browser-model' });

        setAiBackendPreference('webllm');

        expect(aiBackendPreferenceStore.value).toBe('auto');
        expect(llmStatusStore.value).toEqual({ state: 'idle' });
    });

    it('clears a ready hosted engine when the hosted preference returns to automatic mode', () => {
        aiBackendPreferenceStore.set('cloud');
        llmStatusStore.set({ state: 'ready', backend: 'cloud', modelId: 'hosted-model' });

        setAiBackendPreference('auto');

        expect(llmStatusStore.value).toEqual({ state: 'idle' });
    });

    it.each(['auto', 'webllm'] as const)(
        'does not let a hosted turn that finishes after the switch to %s leave the hosted engine ready',
        (preference) => {
            aiBackendPreferenceStore.set('cloud');
            const turn = answeringStatus.openTurn();
            answeringStatus.publish(turn, {
                state: 'generating',
                backend: 'cloud',
                provider: 'anthropic',
                modelId: 'hosted-model',
            });

            setAiBackendPreference(preference);
            answeringStatus.settle(turn, { state: 'ready', backend: 'cloud', modelId: 'hosted-model' });

            expect(llmStatusStore.value).toEqual({ state: 'idle' });
        }
    );

    it('lets a browser turn that finishes after the switch to automatic mode leave its engine ready', () => {
        aiBackendPreferenceStore.set('webllm');
        const ready: LlmEngineStatus = { state: 'ready', backend: 'webllm', modelId: 'local-model' };
        const turn = answeringStatus.openTurn();
        answeringStatus.publish(turn, { state: 'generating', backend: 'webllm', modelId: 'local-model' });

        setAiBackendPreference('auto');
        answeringStatus.settle(turn, ready);

        expect(llmStatusStore.value).toEqual(ready);
    });

    it('aborts in-flight generation before switching backend', () => {
        const controller = new AbortController();
        setActiveAborter(controller);
        const turn = answeringStatus.openTurn();
        answeringStatus.publish(turn, { state: 'generating', backend: 'webllm', modelId: 'local-model' });

        setAiBackendPreference('retired-local-provider');

        expect(controller.signal.aborted).toBe(true);

        answeringStatus.settle(turn, answeringStatus.readSettled());

        expect(llmStatusStore.value).toEqual({ state: 'idle' });
    });

    it('invalidates an in-flight engine load when the preference changes', () => {
        llmStatusStore.set({ state: 'loading', progress: 0.5, text: 'Loading AI engine...' });

        setAiBackendPreference('cloud');

        expect(aiBackendPreferenceStore.value).toBe('cloud');
        expect(llmStatusStore.value).toEqual({ state: 'idle' });
    });
});
