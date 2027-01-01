import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandPaletteLabelsPort } from '#/app/__tests__/fillCommandPaletteLabelsPort';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { capabilityStore } from '#/modules/BrowserAi/stores';
import { clearHandlerRegistry } from '#/modules/Command/stores';
import { clearUndoHistory, resetActionReplayAuthority } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { LocalModelDownloadRequiredError } from '../../../errors/LocalModelDownloadRequiredError';
import { DEFAULT_AGENT_RESOURCE_LIMITS } from '../../../models/AgentResourceLimits';
import {
    LOCAL_CONTEXT_WINDOW_EXCEEDED_FAILURE_CODE,
    LOCAL_PLANNER_REQUIRED_FAILURE_CODE,
} from '../../../models/LocalPlanningBudget';
import { DEFAULT_WEBLLM_MODEL_ID, WEBLLM_MODELS, WEBLLM_PLANNING_MODEL_IDS } from '../../../models/ModelInfo';
import { type ModelProviderResult } from '../../../models/ModelProviderProtocol';
import { type ProjectContext } from '../../../models/ProjectContext';
import { cloudSession } from '../../../repositories/cloudLlm/cloudSession';
import { engineState } from '../../../repositories/webLlm/engineLifecycleState';
import { generateWebLlmCompletion } from '../../../repositories/webLlm/generateWebLlmCompletion';
import { initWebLlmEngine } from '../../../repositories/webLlm/initWebLlmEngine';
import { agentResourceLimitsStore } from '../../../stores/agentResourceLimitsStore';
import { clearAiHistory } from '../../../stores/aiActionHistoryStore';
import { aiBackendPreferenceStore } from '../../../stores/aiBackendPreferenceStore';
import { chatStore, clearChatMessages } from '../../../stores/chatStore';
import { hostedLlmProviderStatusStore } from '../../../stores/hostedLlmProviderStatusStore';
import { llmStatusStore } from '../../../stores/llmStatusStore';
import { machineMemoryStore } from '../../../stores/machineMemoryStore';
import { clearPendingActionConfirmations } from '../../../stores/pendingActionConfirmationStore';
import { HOSTED_PROJECT_EDIT_REMEDY } from '../../../transformers/localContextWindowRefusal';
import { agentRunLifecycle } from '../../agentRunLifecycle';
import { type AiChangeNotification } from '../../aiChangeNotificationState';
import { chooseLocalModel } from '../../aiRuntimeQueries/chooseLocalModel';
import { resolveLocalModelToAutoLoad } from '../../aiRuntimeQueries/resolveLocalModelToAutoLoad';
import { describeNoAiBackendRemedy } from '../../describeNoAiBackendRemedy';
import { parsePromptToActions } from '../../parsePromptToActions';
import { sendChatMessage } from '../../sendChatMessage';
import { submitAdmittedPromptRequest } from '../../submitAdmittedPromptRequest';
import { subscribeAiChangeNotification } from '../../subscribeAiChangeNotification';

registerDeviceEnginePorts();
fillCommandPaletteLabelsPort();

const mocks = vi.hoisted(() => ({
    initWebLlmEngine: vi.fn(),
    isWebLlmLoaded: vi.fn(() => false),
    generateWebLlmCompletion: vi.fn(),
    generateCloudToolCalls: vi.fn(),
}));

vi.mock('../../../repositories/webLlm/initWebLlmEngine', () => ({
    initWebLlmEngine: mocks.initWebLlmEngine,
}));
vi.mock('../../../repositories/webLlm/isWebLlmLoaded', () => ({
    isWebLlmLoaded: mocks.isWebLlmLoaded,
}));
vi.mock('../../../repositories/webLlm/generateWebLlmCompletion', () => ({
    generateWebLlmCompletion: mocks.generateWebLlmCompletion,
}));
vi.mock('../../../repositories/cloudLlm/cloudInference/generateCloudToolCalls', () => ({
    generateCloudToolCalls: mocks.generateCloudToolCalls,
}));

const SUPPORTED_WEBGPU_REPORT = {
    capability: 'supported' as const,
    webGpu: { status: 'supported' as const },
    webGpuTier: 'not-measured' as const,
    crossOriginIsolated: true,
    workerAvailable: true,
    opfsAvailable: true,
    inference: { status: 'not-measured' as const, reason: 'not-requested' as const },
    detectedAt: 0,
};

const HOSTED_STATUS = {
    provider: 'anthropic' as const,
    model: 'claude-hosted',
    baseUrl: null,
    authentication: 'api-key' as const,
    reasoningEffort: null,
    thinking: null,
};

const BASE_CONTEXT: ProjectContext = {
    tempo: 120,
    timeSignature: [4, 4],
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 0,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 16,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    masterGain: 0.8,
    tracks: [
        {
            id: 'track-bass',
            name: 'Bass',
            kind: 'audio',
            muted: false,
            soloed: false,
            soloSafe: false,
            armed: false,
            gain: 0.8,
            pan: 0,
            automationMode: 'read',
            outputId: 'master',
            clipCount: 0,
            deviceCount: 0,
            clips: [],
            devices: [],
            sends: [],
        },
    ],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
};

const STANDARD_OVERFLOW_PROMPT = `Describe this project. ${'1234567890 '.repeat(1200)}`;
const PRO_OVERFLOW_PROMPT = `Describe this project. ${'1234567890 '.repeat(3600)}`;

describe('local chat and hosted edits', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        vi.clearAllMocks();
        mocks.isWebLlmLoaded.mockReturnValue(false);
        mocks.initWebLlmEngine.mockResolvedValue(undefined);
        mocks.generateWebLlmCompletion.mockResolvedValue(
            JSON.stringify([
                {
                    id: 'answer-1',
                    name: 'answer.respond',
                    arguments: { answer: 'The project has one audio track named Bass.' },
                },
            ])
        );
        aiBackendPreferenceStore.set('auto');
        hostedLlmProviderStatusStore.set(null);
        capabilityStore.set({ phase: 'done', report: SUPPORTED_WEBGPU_REPORT });
        machineMemoryStore.set({ state: 'known', totalBytes: 64_000_000_000, gpuBudgetBytes: 48_000_000_000 });
        engineState.activeModelId = DEFAULT_WEBLLM_MODEL_ID;
        llmStatusStore.set({ state: 'idle' });
    });

    afterEach(async () => {
        clearHandlerRegistry();
        await cloudSession.clear();
        hostedLlmProviderStatusStore.set(null);
        aiBackendPreferenceStore.set('auto');
        capabilityStore.set({ phase: 'idle' });
        machineMemoryStore.set({ state: 'unread' });
        engineState.activeModelId = DEFAULT_WEBLLM_MODEL_ID;
        llmStatusStore.set({ state: 'idle' });
    });

    it('keeps WEBLLM_PLANNING_MODEL_IDS empty, defaults to Standard, and describes local chat without Recommended or edit claims', () => {
        expect(WEBLLM_PLANNING_MODEL_IDS.size).toBe(0);
        expect(DEFAULT_WEBLLM_MODEL_ID).toBe('Qwen3-4B-q4f16_1-MLC');
        expect(WEBLLM_MODELS).toHaveLength(4);
        for (const model of WEBLLM_MODELS) {
            expect(model.description).toMatch(/local chat and MIDI ideas/i);
            expect(model.description).toMatch(/hosted model/i);
            expect(model.description).not.toMatch(/plans project edits|recommended/i);
        }
    });

    it.each(WEBLLM_MODELS.map((model) => ({ id: model.id, tier: model.tier })))(
        'refuses project-edit planning on $tier ($id) before loading or downloading, pointing to a hosted provider',
        async ({ id }) => {
            engineState.activeModelId = id;
            const providerResults: ModelProviderResult[] = [];

            const result = await parsePromptToActions({
                prompt: 'turn down the bass track',
                context: BASE_CONTEXT,
                projectRevision: 'rev-1',
                onProviderResult: (entry) => providerResults.push(entry),
            });

            expect(initWebLlmEngine).not.toHaveBeenCalled();
            expect(generateWebLlmCompletion).not.toHaveBeenCalled();
            expect(result.actions).toEqual([]);
            expect(result.rejectionReason).toBeUndefined();
            expect(result.planningOutcome).toEqual({
                kind: 'denied',
                reason: HOSTED_PROJECT_EDIT_REMEDY,
            });
            expect(providerResults).toHaveLength(1);
            expect(providerResults[0]?.failure).toMatchObject({
                code: LOCAL_PLANNER_REQUIRED_FAILURE_CODE,
                retryable: false,
                safeMessage: HOSTED_PROJECT_EDIT_REMEDY,
            });
        }
    );

    it.each(WEBLLM_MODELS.map((model) => ({ id: model.id, tier: model.tier })))(
        'allows Explain on $tier ($id) when the request fits its context window',
        async ({ id }) => {
            engineState.activeModelId = id;
            mocks.isWebLlmLoaded.mockReturnValue(true);

            const result = await parsePromptToActions({
                prompt: 'What tracks are in this project?',
                context: BASE_CONTEXT,
                projectRevision: 'rev-1',
                profile: 'readonly-answer',
            });

            expect(generateWebLlmCompletion).toHaveBeenCalledOnce();
            expect(result.actions).toEqual([]);
            expect(result.requiresConfirmation).toBe(false);
            expect(result.planningOutcome).toMatchObject({
                kind: 'answer',
                answer: 'The project has one audio track named Bass.',
            });
        }
    );

    it('refuses an oversized Explain request on Standard and suggests Pro when offered by the machine', async () => {
        engineState.activeModelId = 'Qwen3-4B-q4f16_1-MLC';
        mocks.isWebLlmLoaded.mockReturnValue(true);
        const providerResults: ModelProviderResult[] = [];

        const result = await parsePromptToActions({
            prompt: STANDARD_OVERFLOW_PROMPT,
            context: BASE_CONTEXT,
            projectRevision: 'rev-1',
            profile: 'readonly-answer',
            onProviderResult: (entry) => providerResults.push(entry),
        });

        expect(generateWebLlmCompletion).not.toHaveBeenCalled();
        expect(providerResults[0]?.failure?.code).toBe(LOCAL_CONTEXT_WINDOW_EXCEEDED_FAILURE_CODE);
        expect(providerResults[0]?.failure?.safeMessage).toContain('Switch to the Pro local model');
        expect(result.rejectionReason).toBeUndefined();
        expect(result.planningOutcome).toEqual({
            kind: 'denied',
            reason: providerResults[0]!.failure!.safeMessage,
        });
    });

    it('refuses an oversized Explain request on Standard without suggesting Pro when the machine only offers up to Standard', async () => {
        machineMemoryStore.set({ state: 'known', totalBytes: 8_000_000_000, gpuBudgetBytes: null });
        engineState.activeModelId = 'Qwen3-4B-q4f16_1-MLC';
        mocks.isWebLlmLoaded.mockReturnValue(true);
        const providerResults: ModelProviderResult[] = [];

        const result = await parsePromptToActions({
            prompt: STANDARD_OVERFLOW_PROMPT,
            context: BASE_CONTEXT,
            projectRevision: 'rev-1',
            profile: 'readonly-answer',
            onProviderResult: (entry) => providerResults.push(entry),
        });

        expect(generateWebLlmCompletion).not.toHaveBeenCalled();
        expect(providerResults[0]?.failure?.code).toBe(LOCAL_CONTEXT_WINDOW_EXCEEDED_FAILURE_CODE);
        expect(providerResults[0]?.failure?.safeMessage).toContain('Use a hosted model for a request this large.');
        expect(providerResults[0]?.failure?.safeMessage).not.toContain('Pro');
        expect(result.rejectionReason).toBeUndefined();
        expect(result.planningOutcome).toEqual({
            kind: 'denied',
            reason: providerResults[0]!.failure!.safeMessage,
        });
    });

    it('refuses an Explain request that exceeds Pro 32k context window and points to a hosted model', async () => {
        engineState.activeModelId = 'Qwen3-8B-q4f16_1-MLC';
        mocks.isWebLlmLoaded.mockReturnValue(true);
        const providerResults: ModelProviderResult[] = [];

        const result = await parsePromptToActions({
            prompt: PRO_OVERFLOW_PROMPT,
            context: BASE_CONTEXT,
            projectRevision: 'rev-1',
            profile: 'readonly-answer',
            onProviderResult: (entry) => providerResults.push(entry),
        });

        expect(generateWebLlmCompletion).not.toHaveBeenCalled();
        expect(providerResults[0]?.failure?.code).toBe(LOCAL_CONTEXT_WINDOW_EXCEEDED_FAILURE_CODE);
        expect(providerResults[0]?.failure?.safeMessage).toContain('Use a hosted model for a request this large.');
        expect(result.rejectionReason).toBeUndefined();
        expect(result.planningOutcome).toEqual({
            kind: 'denied',
            reason: providerResults[0]!.failure!.safeMessage,
        });
    });

    it('still executes deterministic no-model preset commands with a local model selected and no hosted provider', async () => {
        engineState.activeModelId = DEFAULT_WEBLLM_MODEL_ID;
        hostedLlmProviderStatusStore.set(null);

        const result = await parsePromptToActions({
            prompt: 'play',
            context: BASE_CONTEXT,
            projectRevision: 'rev-1',
        });

        expect(initWebLlmEngine).not.toHaveBeenCalled();
        expect(generateWebLlmCompletion).not.toHaveBeenCalled();
        expect(mocks.generateCloudToolCalls).not.toHaveBeenCalled();
        expect(result.actions).toHaveLength(1);
        expect(result.actions[0]?.type).toBe('setPlayback');
        expect(result.planningOutcome).toEqual({ kind: 'proposal' });
    });

    it('never sends an Automatic request to a configured hosted provider, even when local editing is refused', async () => {
        await cloudSession.replace_runtime({
            provider: 'anthropic',
            model: 'claude-hosted',
            authentication: 'api-key',
            session_id: 'session-00000000000000000000000000000000',
        });
        hostedLlmProviderStatusStore.set(HOSTED_STATUS);
        aiBackendPreferenceStore.set('auto');

        const editResult = await parsePromptToActions({
            prompt: 'turn down the bass track',
            context: BASE_CONTEXT,
            projectRevision: 'rev-1',
        });

        expect(mocks.generateCloudToolCalls).not.toHaveBeenCalled();
        expect(editResult.rejectionReason).toBeUndefined();
        expect(editResult.planningOutcome).toEqual({
            kind: 'denied',
            reason: HOSTED_PROJECT_EDIT_REMEDY,
        });
    });

    it('selects Standard by default, falls back to Light when Standard is not offered, preserves picked models, and never auto-downloads', async () => {
        machineMemoryStore.set({ state: 'unread' });
        engineState.activeModelId = DEFAULT_WEBLLM_MODEL_ID;
        expect(resolveLocalModelToAutoLoad()).toBe('Qwen3-4B-q4f16_1-MLC');

        machineMemoryStore.set({ state: 'known', totalBytes: 3_000_000_000, gpuBudgetBytes: null });
        expect(resolveLocalModelToAutoLoad()).toBe('Qwen3-1.7B-q4f16_1-MLC');

        machineMemoryStore.set({ state: 'known', totalBytes: 16_000_000_000, gpuBudgetBytes: null });
        const offered = WEBLLM_MODELS.filter((model) => model.tier !== 'large');
        expect(chooseLocalModel(offered, 'Qwen3-8B-q4f16_1-MLC')?.id).toBe('Qwen3-8B-q4f16_1-MLC');
        expect(chooseLocalModel(offered, 'Llama-3.1-70B-Instruct-q3f16_1-MLC')?.id).toBe('Qwen3-4B-q4f16_1-MLC');

        mocks.isWebLlmLoaded.mockReturnValue(false);
        mocks.initWebLlmEngine.mockRejectedValue(
            new LocalModelDownloadRequiredError('Explicit model-download consent is required.')
        );

        const explainResult = await parsePromptToActions({
            prompt: 'What tracks are in this project?',
            context: BASE_CONTEXT,
            projectRevision: 'rev-1',
            profile: 'readonly-answer',
        });

        expect(initWebLlmEngine).toHaveBeenCalledWith('Qwen3-4B-q4f16_1-MLC', expect.any(Object));
        expect(explainResult.planningOutcome).toEqual({
            kind: 'denied',
            reason: describeNoAiBackendRemedy({ readonly: true }),
        });
    });

    it('returns the hosted-edit remedy for edits and the local-or-hosted remedy for Explain, with the Automatic prefix when needed', () => {
        hostedLlmProviderStatusStore.set(null);
        aiBackendPreferenceStore.set('auto');

        const editRemedy = describeNoAiBackendRemedy();
        expect(editRemedy).toBe(HOSTED_PROJECT_EDIT_REMEDY);
        expect(editRemedy).not.toContain('load the local model');
        expect(editRemedy).not.toMatch(/OpenAI|Anthropic|Claude|GPT|Gemini/iu);

        const explainRemedy = describeNoAiBackendRemedy({ readonly: true });
        expect(explainRemedy).toContain('load the local model in Settings > AI > AI Model Manager');
        expect(explainRemedy).toContain('Hosted provider as the AI execution backend');
        expect(explainRemedy).not.toMatch(/OpenAI|Anthropic|Claude|GPT|Gemini/iu);

        hostedLlmProviderStatusStore.set(HOSTED_STATUS);
        expect(describeNoAiBackendRemedy()).toBe(
            `Automatic uses only the local model and never sends requests to a hosted provider. ${HOSTED_PROJECT_EDIT_REMEDY}`
        );
        expect(describeNoAiBackendRemedy({ readonly: true })).toMatch(
            /^Automatic uses only the local model and never sends requests to a hosted provider\. This request needs an AI model/
        );

        aiBackendPreferenceStore.set('cloud');
        expect(describeNoAiBackendRemedy()).toBe(HOSTED_PROJECT_EDIT_REMEDY);
    });

    describe('surface delivery of unmasked local refusals', () => {
        const notifications: AiChangeNotification[] = [];
        let unsubscribeAiChange: () => void = () => undefined;

        beforeEach(() => {
            vi.stubGlobal('navigator', {
                ...navigator,
                locks: {
                    request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
                },
            });
            configureAutomergeStoragePort(null);
            resetCrdtProjectAuthority('local chat hosted edits surface test');
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();
            trackStore.set({
                tracks: [createTrack({ id: 'track-bass', name: 'Bass', kind: 'audio' })],
                selectedTrackId: null,
                ghostClips: [],
            });
            projectStore.set({
                ...structuredClone(defaultProjectStoreState),
                loading: false,
                initialized: true,
            });
            transportStore.set(structuredClone(defaultTransportState));
            clearUndoHistory();
            resetActionReplayAuthority();
            clearAiHistory();
            clearPendingActionConfirmations();
            clearChatMessages();
            chatStore.set({ messages: [], isGenerating: false, enableReasoning: false, chatMode: 'prompt' });
            agentRunLifecycle.clear();
            agentResourceLimitsStore.set(DEFAULT_AGENT_RESOURCE_LIMITS);
            notifications.length = 0;
            unsubscribeAiChange = subscribeAiChangeNotification((notification) => {
                notifications.push(notification);
            });
        });

        afterEach(() => {
            unsubscribeAiChange();
            engineState.engine = null;
            clearChatMessages();
            clearPendingActionConfirmations();
            clearAiHistory();
            clearUndoHistory();
            resetActionReplayAuthority();
            agentRunLifecycle.clear();
            trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
            configureAutomergeStoragePort(null);
            removeCrdtDoc('root');
            vi.unstubAllGlobals();
        });

        it('renders the hosted-edit remedy verbatim in Chat instead of the generic planning rejection', async () => {
            await sendChatMessage('turn down the bass track');

            const reply = chatStore.value?.messages.at(-1);
            expect(reply).toMatchObject({
                role: 'assistant',
                content: HOSTED_PROJECT_EDIT_REMEDY,
                error: HOSTED_PROJECT_EDIT_REMEDY,
            });
            expect(reply?.content).not.toContain('could not complete this request');
        });

        it('renders the Explain context-window shortfall verbatim in Chat instead of the generic planning rejection', async () => {
            engineState.activeModelId = 'Qwen3-4B-q4f16_1-MLC';
            engineState.engine = { interruptGenerate: vi.fn(), chat: { completions: { create: vi.fn() } } };
            mocks.isWebLlmLoaded.mockReturnValue(true);

            await sendChatMessage(STANDARD_OVERFLOW_PROMPT, { mode: 'explain' });

            const reply = chatStore.value?.messages.at(-1);
            expect(reply?.role).toBe('assistant');
            expect(reply?.content).toContain('Switch to the Pro local model');
            expect(reply?.error).toBe(reply?.content);
            expect(reply?.content).not.toContain('could not complete this request');
        });

        it('notifies the hosted-edit remedy verbatim on the Prompt Bar instead of the generic planning rejection', async () => {
            const result = await submitAdmittedPromptRequest({
                prompt: 'turn down the bass track',
                source: 'prompt-bar',
            });

            expect(result.status).toBe('no-op');
            expect(notifications).toHaveLength(1);
            expect(notifications[0]).toMatchObject({
                kind: 'notice',
                summary: HOSTED_PROJECT_EDIT_REMEDY,
            });
            expect(notifications[0]?.summary).not.toContain('could not complete this request');
        });
    });
});
