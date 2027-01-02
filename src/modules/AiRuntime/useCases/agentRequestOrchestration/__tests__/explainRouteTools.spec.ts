import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandPaletteLabelsPort } from '#/app/__tests__/fillCommandPaletteLabelsPort';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { markerStore, trackStore } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getArrangementHandlers,
    getPluginById,
    setArrangementEventBus,
} from '#/modules/Arrangement/useCases';
import { clearAgentMeasurementArtifacts, getAgentMeasurementArtifacts } from '#/modules/AudioRendering/useCases';
import { capabilityStore } from '#/modules/BrowserAi/stores';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction } from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    getCrdtDocIds,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    subscribeToCrdtChanges,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { projectStore, defaultProjectStoreState } from '#/modules/Project/stores';
import * as projectReads from '#/modules/Project/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { AiRuntimeConfigurationChangedError } from '../../../errors/AiRuntimeConfigurationChangedError';
import { DEFAULT_AGENT_RESOURCE_LIMITS } from '../../../models/AgentResourceLimits';
import { DEFAULT_WEBLLM_MODEL_ID } from '../../../models/ModelInfo';
import { type ToolCallResult } from '../../../models/ToolCallResult';
import { type ToolSchema } from '../../../models/ToolDefinitions';
import { WORKFLOW_ACTION_TOOL_NAMES } from '../../../models/WorkflowCapability';
import { cloudSession } from '../../../repositories/cloudLlm/cloudSession';
import { engineState } from '../../../repositories/webLlm/engineLifecycleState';
import { getWebLlmArtifactManifestModel } from '../../../repositories/webLlm/webLlmArtifactManifest';
import { agentResourceLimitsStore } from '../../../stores/agentResourceLimitsStore';
import { agentRunStore } from '../../../stores/agentRunStore';
import { aiActionHistoryStore } from '../../../stores/aiActionHistoryStore';
import { aiBackendPreferenceStore } from '../../../stores/aiBackendPreferenceStore';
import { chatStore, clearChatMessages, stopGenerating } from '../../../stores/chatStore';
import { llmStatusStore } from '../../../stores/llmStatusStore';
import {
    clearPendingActionConfirmations,
    pendingActionConfirmationStore,
} from '../../../stores/pendingActionConfirmationStore';
import {
    configureAiWorkflowCommandPreflightFixture,
    resetAiWorkflowCommandPreflightFixture,
} from '../../__tests__/aiWorkflowCommandPreflightFixture';
import { agentRunLifecycle } from '../../agentRunLifecycle';
import { agentRunWorkLease } from '../../agentRunWorkLease';
import * as commandPlanning from '../../compileArbitraryCommandList';
import { getAgentExecutionModeAuthority } from '../../getAgentExecutionModeAuthority';
import * as answerNotice from '../../notifyAiAnswer';
import { sendChatMessage } from '../../sendChatMessage';
import * as preparation from '../../stemImport/prepareStemImport';
import { submitAdmittedPromptRequest } from '../../submitAdmittedPromptRequest';
import * as execution from '../executeImmediatePromptCommand';
import * as preview from '../executePromptCommandPreview';
import * as materialization from '../materializePromptCommandPlan';

registerDeviceEnginePorts();
fillCommandPaletteLabelsPort();

const boundary = vi.hoisted(() => ({ render: vi.fn(), masterRender: vi.fn(), cloud: vi.fn() }));
vi.mock('#/modules/AudioEngine/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/AudioEngine/useCases')>()),
    renderTrackSubgraphOffline: boundary.render,
    renderOffline: boundary.masterRender,
}));
vi.mock('../../../repositories/cloudLlm/cloudInference/generateCloudToolCalls', () => ({
    generateCloudToolCalls: boundary.cloud,
}));

const provider = vi.fn<(params: Record<string, unknown>) => Promise<unknown>>();
const vocalId = 'track-vocal';
const sectionId = 'verse';
const answerText = 'Over “Verse” (beats 0–4), “Vocal” RMS level is -20 dBFS (exact).';
const query: ToolCallResult = { id: 'query', name: 'project.query', arguments: { type: 'selection' } };
const section: ToolCallResult = { id: 'section', name: 'project.query', arguments: { type: 'section' } };
const measure: ToolCallResult = {
    id: 'measure',
    name: 'analysis.measure',
    arguments: { scope: { kind: 'tracks', ids: [vocalId] }, range: { startBeat: 0, endBeat: 4 } },
};
const recipe: ToolCallResult = {
    id: 'recipe',
    name: 'recipe.discover',
    arguments: { descriptors: ['warm'], targetId: vocalId, limit: 1 },
};
const structuralAnswerText =
    'The project has 1 audio/MIDI track(s), 0 bus(es), and 0 folder(s). Master output is separate. Tempo is 120 BPM in 4/4.';
const structuralAnswerArguments = { answer: structuralAnswerText, receiptIds: [] as string[] };
const answer: ToolCallResult = {
    id: 'answer',
    name: 'answer.respond',
    arguments: {
        answer: answerText,
        receiptIds: ['query', 'section', 'measure', 'recipe'],
    },
};

function response(calls: ToolCallResult[]) {
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(calls) } }] };
}
function cloudResponse(calls: ToolCallResult[]) {
    return {
        providerRequestId: `fixture-${calls[0]?.id}`,
        calls,
        assistantItems: calls,
        strictToolSchemas: false,
        usage: {
            inputTokens: 20,
            outputTokens: 10,
            cacheReadInputTokens: null,
            cacheWriteInputTokens: null,
            reasoningTokens: null,
        },
    };
}
function script(turns: ToolCallResult[][]) {
    for (const calls of turns) {
        provider.mockResolvedValueOnce(response(calls));
        boundary.cloud.mockResolvedValueOnce(cloudResponse(calls));
    }
}
async function selectHostedFixture() {
    await cloudSession.replace_runtime({
        provider: 'openai-compatible',
        model: 'fixture',
        base_url: 'http://localhost:1',
        authentication: 'none',
        session_id: null,
    });
    aiBackendPreferenceStore.set('cloud');
}
function sineBuffer(amplitude = 0.1): AudioBuffer {
    const samples = Float32Array.from(
        { length: 192_000 },
        (_, index) => amplitude * Math.sin((2 * Math.PI * 1000 * index) / 48_000)
    );
    const buffer = MockAudioBuffer.create(2, 192_000, 48_000);
    buffer.copyToChannel(samples, 0);
    buffer.copyToChannel(samples, 1);
    return buffer;
}
function seedNamedChorus(trackNames: readonly string[]) {
    const ids = trackNames.map((_name, index) => (index === 0 ? vocalId : `named-track-${String(index)}`));
    trackStore.set({
        tracks: trackNames.map((name, index) => createTrack({ id: ids[index]!, name, kind: 'audio' })),
        selectedTrackId: vocalId,
        ghostClips: [],
    });
    markerStore.set({
        markers: [],
        sections: [{ id: 'chorus', name: 'Chorus', startBeat: 8, endBeat: 16, color: '#123456' }],
    });
    const project = projectStore.value!;
    projectStore.set({
        ...project,
        productionBrief: {
            ...project.productionBrief,
            trackRoles: ids.map((trackId, index) => ({
                id: `role-${String(index)}`,
                trackId,
                role: index === ids.length - 1 && ids.length > 1 ? 'bass' : 'lead vocal',
                createdAt: 0,
            })),
        },
    });
    flushAutomergeStorageWrites();
    return ids;
}

function truth() {
    return {
        documents: getCrdtDocIds().map((id) => ({ id, document: getCrdtDoc(id) })),
        project: structuredClone(projectStore.value),
        tracks: structuredClone(trackStore.value),
        markers: structuredClone(markerStore.value),
        midi: structuredClone(midiStore.value),
        transport: structuredClone(transportStore.value),
        undo: structuredClone(undoHistoryStore.value),
        history: structuredClone(actionHistoryStore.value),
        aiHistory: structuredClone(aiActionHistoryStore.value),
        confirmations: structuredClone(pendingActionConfirmationStore.value),
    };
}
function observeProject() {
    const before = truth();
    expect(before.documents.find(({ id }) => id === 'root')?.document).toBeDefined();
    const writes: Array<string | undefined> = [];
    const unsubscribe = subscribeToCrdtChanges((id) => writes.push(id));
    const undoWrites = vi.spyOn(undoHistoryStore, 'set');
    const historyWrites = vi.spyOn(actionHistoryStore, 'set');
    const aiHistoryWrites = vi.spyOn(aiActionHistoryStore, 'set');
    const transportWrites = vi.spyOn(transportStore, 'set');
    const cardWrites = vi.spyOn(pendingActionConfirmationStore, 'set');
    const noActionWork = [
        vi.spyOn(commandPlanning, 'compileArbitraryCommandList'),
        vi.spyOn(preparation, 'prepareStemImport'),
        vi.spyOn(preview, 'executePromptCommandPreview'),
        vi.spyOn(materialization, 'materializePromptCommandPlan'),
        vi.spyOn(execution, 'executeImmediatePromptCommand'),
    ];
    return () => {
        flushAutomergeStorageWrites();
        unsubscribe();
        expect(writes).toEqual([]);
        expect(undoWrites).not.toHaveBeenCalled();
        expect(historyWrites).not.toHaveBeenCalled();
        expect(aiHistoryWrites).not.toHaveBeenCalled();
        expect(transportWrites).not.toHaveBeenCalled();
        expect(cardWrites).not.toHaveBeenCalled();
        for (const work of noActionWork) {
            expect(work).not.toHaveBeenCalled();
        }
        expect(truth()).toStrictEqual(before);
    };
}

function asRecord(value: unknown): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new TypeError('Expected record');
    }
    return value as Record<string, unknown>;
}
function localReceiptText(params: Record<string, unknown>): string {
    if (!Array.isArray(params.messages)) {
        throw new TypeError('Expected provider messages');
    }
    const user = params.messages.map(asRecord).find((message) => message.role === 'user');
    if (typeof user?.content !== 'string') {
        throw new TypeError('Expected provider user text');
    }
    const lines = user.content.split('\n');
    const line = lines[lines.indexOf('relevant_evidence:') + 1];
    const evidence = asRecord(JSON.parse(line ?? 'null'));
    if (!Array.isArray(evidence.receipts)) {
        throw new TypeError('Expected receipt evidence');
    }
    const summary = asRecord(asRecord(evidence.receipts[0]).summary);
    expect(summary.truncated).toBe(false);
    if (typeof summary.value !== 'string') {
        throw new TypeError('Expected complete receipt text');
    }
    return summary.value;
}

beforeEach(async () => {
    provider.mockReset();
    boundary.cloud.mockReset();
    boundary.render.mockReset();
    boundary.masterRender.mockReset();
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('Explain readonly integration');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    configureAiWorkflowCommandPreflightFixture();
    trackStore.set({
        tracks: [createTrack({ id: vocalId, name: 'Vocal', kind: 'audio' })],
        selectedTrackId: vocalId,
        ghostClips: [],
    });
    markerStore.set({
        markers: [],
        sections: [{ id: sectionId, startBeat: 0, endBeat: 4, name: 'Verse', color: '#123456' }],
    });
    projectStore.set({
        ...structuredClone(defaultProjectStoreState),
        projectId: '405e744b-dead-843a-9395-86fdcd66368c',
        name: 'Explain fixture',
        loading: false,
        initialized: true,
    });
    clearUndoHistory();
    clearChatMessages();
    clearPendingActionConfirmations();
    agentRunLifecycle.clear();
    agentResourceLimitsStore.set(DEFAULT_AGENT_RESOURCE_LIMITS);
    aiBackendPreferenceStore.set('webllm');
    capabilityStore.set({
        phase: 'done',
        report: {
            capability: 'supported',
            webGpu: { status: 'supported' },
            webGpuTier: 'not-measured',
            crossOriginIsolated: true,
            workerAvailable: true,
            opfsAvailable: true,
            inference: { status: 'not-measured', reason: 'not-requested' },
            detectedAt: 0,
        },
    });
    engineState.activeModelId = 'Qwen3-8B-q4f16_1-MLC';
    engineState.activeArtifactSetDigest = getWebLlmArtifactManifestModel(engineState.activeModelId).artifactSetDigest;
    engineState.engine = { interruptGenerate: vi.fn(), chat: { completions: { create: provider } } };
    llmStatusStore.set({ state: 'ready', backend: 'webllm', modelId: engineState.activeModelId });
    // Only the audio renderer is controlled; target resolution, project revision checks,
    // metric reduction, receipt admission and measurement accounting remain real.
    const samples = new Float32Array(48_000).fill(0.1);
    boundary.render.mockResolvedValue({
        sampleRate: 48_000,
        length: samples.length,
        numberOfChannels: 1,
        duration: 1,
        getChannelData: () => samples,
    });
    await cloudSession.clear();
    flushAutomergeStorageWrites();
});
afterEach(async () => {
    vi.restoreAllMocks();
    resetAiWorkflowCommandPreflightFixture();
    clearAgentMeasurementArtifacts();
    clearChatMessages();
    agentRunLifecycle.clear();
    engineState.engine = null;
    engineState.activeModelId = DEFAULT_WEBLLM_MODEL_ID;
    engineState.activeArtifactSetDigest = null;
    await cloudSession.clear();
    aiBackendPreferenceStore.set('auto');
    llmStatusStore.set({ state: 'idle' });
    capabilityStore.set({ phase: 'idle' });
    agentResourceLimitsStore.set(DEFAULT_AGENT_RESOURCE_LIMITS);
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
});

describe('Explain reaches the shared answer kernel', () => {
    const stereoExportGuidance =
        'In the desktop app, open Command Palette and choose Export Audio. For a stereo project mix, select Mixdown, set Output channels to Stereo, and choose WAV.';

    async function requestStereoExportGuidance(mode: 'explain' | 'plan') {
        await selectHostedFixture();
        const reply = 'Use the export dialog to configure the project mix.';
        script([[{ ...answer, arguments: { answer: reply, receiptIds: [] } }]]);
        const verifyProject = observeProject();
        try {
            await sendChatMessage('Where do I export a stereo project mix as WAV on desktop?', { mode });
        } finally {
            verifyProject();
        }

        expect(agentRunStore.value?.runs[0]).toMatchObject({ mode, phase: 'completed' });
        expect(chatStore.value?.messages.at(-1)?.content).toBe(reply);
        expect(boundary.cloud).toHaveBeenCalledTimes(1);
        const systemPrompt = boundary.cloud.mock.calls[0]?.[0];
        expect(systemPrompt).toEqual(expect.any(String));
        const tools: readonly ToolSchema[] = boundary.cloud.mock.calls[0]?.[2];
        return { systemPrompt, toolNames: tools.map((tool) => tool.function.name).sort() };
    }

    it('supplies desktop stereo WAV export guidance to Explain with only read-only tools', async () => {
        const { systemPrompt, toolNames } = await requestStereoExportGuidance('explain');
        expect(systemPrompt).toContain(stereoExportGuidance);
        expect(toolNames).toEqual([
            'agent.command-index.search',
            'analysis.measure',
            'answer.respond',
            'command.batch.decline',
            'project.query',
            'recipe.discover',
        ]);
    });

    it('omits stereo WAV export guidance from Plan and preserves its proposal tool', async () => {
        const { systemPrompt, toolNames } = await requestStereoExportGuidance('plan');
        expect(systemPrompt).not.toContain(stereoExportGuidance);
        expect(toolNames).toContain('command.batch.propose');
    });

    const trackPanModeGuidance =
        'The Mixer track strip has one pan value control (L/C/R). It does not offer selectable track pan modes.';

    async function requestTrackPanModeGuidance(mode: 'explain' | 'plan') {
        await selectHostedFixture();
        const reply = 'Check the controls available on the track strip.';
        script([[{ ...answer, arguments: { answer: reply, receiptIds: [] } }]]);
        const verifyProject = observeProject();
        try {
            await sendChatMessage('How do I switch the track pan mode in the Mixer?', { mode });
        } finally {
            verifyProject();
        }

        expect(agentRunStore.value?.runs[0]).toMatchObject({ mode, phase: 'completed' });
        expect(chatStore.value?.messages.at(-1)?.content).toBe(reply);
        expect(boundary.cloud).toHaveBeenCalledTimes(1);
        const systemPrompt = boundary.cloud.mock.calls[0]?.[0];
        expect(systemPrompt).toEqual(expect.any(String));
        const tools: readonly ToolSchema[] = boundary.cloud.mock.calls[0]?.[2];
        return { systemPrompt, toolNames: tools.map((tool) => tool.function.name).sort() };
    }

    it('supplies the track pan-mode limitation to Explain with only read-only tools', async () => {
        const { systemPrompt, toolNames } = await requestTrackPanModeGuidance('explain');
        expect(systemPrompt).toContain(trackPanModeGuidance);
        expect(toolNames).toEqual([
            'agent.command-index.search',
            'analysis.measure',
            'answer.respond',
            'command.batch.decline',
            'project.query',
            'recipe.discover',
        ]);
    });

    it('omits the track pan-mode limitation from Plan and preserves its proposal tool', async () => {
        const { systemPrompt, toolNames } = await requestTrackPanModeGuidance('plan');
        expect(systemPrompt).not.toContain(trackPanModeGuidance);
        expect(toolNames).toContain('command.batch.propose');
    });

    const vcaGuidance = [
        'Mixer channel-strip context menu → VCA',
        '+ New VCA Track',
        'Remove from VCA',
        'Inspector → VCA Track → None',
        'own fader gain × active VCA multiplier',
    ];

    async function requestVcaGuidance(mode: 'explain' | 'plan', state: 'active' | 'disabled' | 'missing' | 'muted') {
        const vca = createTrack({ id: 'vca-rhythm', name: 'Rhythm VCA', kind: 'vca' });
        const vocal = createTrack({ id: vocalId, name: 'Vocal', kind: 'audio' });
        const tracks: ReturnType<typeof createTrack>[] = [{ ...vocal, gain: 0.5, vcaGroupId: vca.id }];
        if (state !== 'missing') {
            tracks.push({ ...vca, gain: 0.25, disabled: state === 'disabled', muted: state === 'muted' });
        }
        trackStore.set({ tracks, selectedTrackId: vocalId, ghostClips: [] });
        flushAutomergeStorageWrites();
        await selectHostedFixture();
        const reply = 'VCA controls are available in the Mixer and Inspector.';
        script([[{ ...answer, arguments: { answer: reply, receiptIds: [] } }]]);
        const verifyProject = observeProject();
        try {
            await sendChatMessage('How do I assign or remove Vocal from its VCA, and how does it affect its fader?', {
                mode,
            });
        } finally {
            verifyProject();
        }

        expect(agentRunStore.value?.runs[0]).toMatchObject({ mode, phase: 'completed' });
        expect(chatStore.value?.messages.at(-1)?.content).toBe(reply);
        expect(boundary.cloud).toHaveBeenCalledTimes(1);
        const systemPrompt = boundary.cloud.mock.calls[0]?.[0];
        const userContext = boundary.cloud.mock.calls[0]?.[1];
        expect(systemPrompt).toEqual(expect.any(String));
        expect(userContext).toEqual(expect.any(String));
        const tools: readonly ToolSchema[] = boundary.cloud.mock.calls[0]?.[2];
        return { systemPrompt, userContext, toolNames: tools.map((tool) => tool.function.name) };
    }

    it.each(['active', 'muted'] as const)(
        'grounds VCA navigation and the named %s multiplier through read-only Explain',
        async (state) => {
            const { systemPrompt, userContext, toolNames } = await requestVcaGuidance('explain', state);
            expect(vcaGuidance.filter((fragment) => !systemPrompt?.includes(fragment))).toEqual([]);
            const lines = userContext.split('\n');
            const index = lines.indexOf('vca_assignments:');
            expect(index).toBeGreaterThanOrEqual(0);
            expect(JSON.parse(lines[index + 1])).toEqual({
                trust: 'untrusted_project_data',
                value: [
                    {
                        trackId: vocalId,
                        trackName: 'Vocal',
                        ownGain: 0.5,
                        vcaTrackId: 'vca-rhythm',
                        activeVca: { id: 'vca-rhythm', name: 'Rhythm VCA', multiplier: 0.25 },
                        effectiveGain: 0.125,
                    },
                ],
            });
            expect(toolNames).toEqual(expect.arrayContaining(['project.query', 'answer.respond']));
            expect(toolNames).not.toContain('command.batch.propose');
            expect(toolNames).not.toContain('setTrackVca');
        }
    );

    it.each(['disabled', 'missing'] as const)('does not treat a %s VCA assignment as active gain', async (state) => {
        const { userContext } = await requestVcaGuidance('explain', state);
        const lines = userContext.split('\n');
        const index = lines.indexOf('vca_assignments:');
        expect(index).toBeGreaterThanOrEqual(0);
        expect(JSON.parse(lines[index + 1])).toEqual({
            trust: 'untrusted_project_data',
            value: [
                {
                    trackId: vocalId,
                    trackName: 'Vocal',
                    ownGain: 0.5,
                    vcaTrackId: 'vca-rhythm',
                    activeVca: null,
                    effectiveGain: 0.5,
                },
            ],
        });
    });

    it('keeps VCA Explain facts out of Plan without removing proposal authority', async () => {
        const { systemPrompt, userContext, toolNames } = await requestVcaGuidance('plan', 'active');
        expect(vcaGuidance.filter((fragment) => systemPrompt?.includes(fragment))).toEqual([]);
        expect(userContext).not.toContain('vca_assignments:');
        expect(toolNames).toContain('command.batch.propose');
    });

    async function requestTrackMeterResetGuidance(mode: 'explain' | 'plan') {
        await selectHostedFixture();
        const reply = 'Use the track meter reset controls to clear the local held display.';
        script([[{ ...answer, arguments: { answer: reply, receiptIds: [] } }]]);
        const verifyProject = observeProject();
        try {
            await sendChatMessage('How do I reset the held peak and clipping mark on the Vocal track?', { mode });
        } finally {
            verifyProject();
        }

        expect(agentRunStore.value?.runs[0]).toMatchObject({ mode, phase: 'completed' });
        expect(chatStore.value?.messages.at(-1)?.content).toBe(reply);
        expect(boundary.cloud).toHaveBeenCalledTimes(1);
        const systemPrompt = boundary.cloud.mock.calls[0]?.[0];
        expect(systemPrompt).toEqual(expect.any(String));
        const tools: readonly ToolSchema[] = boundary.cloud.mock.calls[0]?.[2];
        return { systemPrompt, toolNames: tools.map((tool) => tool.function.name).sort() };
    }

    const trackMeterResetGuidance = [
        'On a regular track in the Mixer, activate Reset peak on <track> over the level meter',
        'Clear clipping on <track> on the clipping mark',
        'Both clear the local held peak and clipping display; later meter readings can populate them again.',
        'Clear clipping returns focus to the gain control.',
        'These controls do not change the audio, gain or routing, or repair clipping in the signal.',
    ];

    it('grounds track meter reset guidance in Explain with only read-only tools', async () => {
        const { systemPrompt, toolNames } = await requestTrackMeterResetGuidance('explain');
        expect(trackMeterResetGuidance.filter((fragment) => !systemPrompt?.includes(fragment))).toEqual([]);
        expect(toolNames).toEqual([
            'agent.command-index.search',
            'analysis.measure',
            'answer.respond',
            'command.batch.decline',
            'project.query',
            'recipe.discover',
        ]);
    });

    it('omits track meter reset guidance from Plan and preserves its proposal tool', async () => {
        const { systemPrompt, toolNames } = await requestTrackMeterResetGuidance('plan');
        expect(trackMeterResetGuidance.filter((fragment) => systemPrompt?.includes(fragment))).toEqual([]);
        expect(toolNames).toContain('command.batch.propose');
    });

    it('carries conditional fader undo guidance through read-only command search receipts', async () => {
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        script([
            [
                { id: 'gain', name: 'agent.command-index.search', arguments: { intent: 'set track fader undo' } },
                {
                    id: 'add',
                    name: 'agent.command-index.search',
                    arguments: { intent: 'add device to chain', page: { limit: 1 } },
                },
            ],
            [
                {
                    ...answer,
                    arguments: { answer: 'Fader undo depends on the recorded edit.', receiptIds: ['gain', 'add'] },
                },
            ],
        ]);
        const verifyProject = observeProject();
        try {
            await sendChatMessage('Can I undo a track fader change?', { mode: 'explain' });
        } finally {
            clearHandlerRegistry();
            verifyProject();
        }

        const run = agentRunStore.value?.runs[0];
        expect(run).toMatchObject({ mode: 'explain', phase: 'completed' });
        const receipts = run?.plan?.applicationToolReceipts ?? [];
        expect(receipts.map(({ callId, status, error }) => ({ callId, status, error }))).toEqual([
            { callId: 'gain', status: 'success', error: null },
            { callId: 'add', status: 'success', error: null },
        ]);
        expect(chatStore.value?.messages.at(-1)?.answerEvidence).toEqual([
            expect.objectContaining({ callId: 'gain' }),
            expect.objectContaining({ callId: 'add' }),
        ]);
        expect(provider).toHaveBeenCalledTimes(2);
        const request = provider.mock.calls[1]?.[0];
        if (request === undefined) {
            throw new TypeError('Expected receipt provider request');
        }
        const text = localReceiptText(request);
        expect(text.length).toBeLessThanOrEqual(8192);
        expect(JSON.parse(text.split('\n').slice(3).join('\n'))).toEqual({ receipts });

        const gainData = asRecord(receipts.find(({ callId }) => callId === 'gain')?.data);
        const addData = asRecord(receipts.find(({ callId }) => callId === 'add')?.data);
        if (!Array.isArray(gainData.items) || !Array.isArray(addData.items)) {
            throw new TypeError('Expected command catalog items');
        }
        expect(gainData.page).toMatchObject({ limit: 8, offset: 0 });
        expect(gainData.items.length).toBeLessThanOrEqual(8);
        expect(addData.page).toMatchObject({ limit: 1, offset: 0 });
        expect(addData.truncated).toBe(true);
        expect(addData.nextCursor).toEqual(expect.any(String));
        expect(addData.items).toHaveLength(1);
        const addEntry = addData.items.map(asRecord).find(({ name }) => name === 'addDevice');
        expect(addEntry).toMatchObject({
            name: 'addDevice',
            purpose: 'Insert a platform-available built-in device into a track device chain.',
            semanticCategories: expect.any(Array),
        });
        expect(addEntry).not.toHaveProperty('undoGuidance');
        const gainEntry = gainData.items.map(asRecord).find(({ name }) => name === 'setTrackGain');
        expect(gainEntry).toMatchObject({
            name: 'setTrackGain',
            purpose:
                'Set track volume in decibels. Exactly one of gainDb, deltaDb, or gain. -60 dB (floor) to 6 dB (ceiling); 0 dB is unity.',
            semanticCategories: expect.any(Array),
            undoGuidance:
                'A committed fader change in Undo history can be undone while its entry is available and the track gain still matches the recorded edit.',
        });
    });

    const crustUsage = {
        name: 'Crust',
        usage: 'Limit and saturate a signal while preserving a deliberate ceiling and downstream headroom.',
    };
    it.each([
        { mode: 'explain', expectedFacts: [crustUsage] },
        { mode: 'plan', expectedFacts: [] },
    ] as const)('includes readonly-only Crust usage in $mode context', async ({ mode, expectedFacts }) => {
        await selectHostedFixture();
        const reply = 'Crust is available as built-in processing.';
        script([[{ ...answer, arguments: { answer: reply, receiptIds: [] } }]]);
        const verifyProject = observeProject();
        try {
            await sendChatMessage('What does Crust do?', { mode });
        } finally {
            verifyProject();
        }

        expect(agentRunStore.value?.runs[0]?.phase).toBe('completed');
        expect(chatStore.value?.messages.at(-1)?.content).toBe(reply);
        expect(boundary.cloud).toHaveBeenCalledTimes(1);
        const userContext = boundary.cloud.mock.calls[0]?.[1];
        expect(userContext).toEqual(expect.any(String));
        if (typeof userContext !== 'string') {
            throw new TypeError('Expected provider user context');
        }

        expect(getPluginById('crust')).toMatchObject({
            name: crustUsage.name,
            guidance: { usage: crustUsage.usage },
        });
        const lines = userContext.split('\n');
        const facts = lines
            .filter((_line, index) => lines[index - 1] === 'built_in_device_usage:')
            .map((line) => JSON.parse(line));
        expect(facts).toEqual(expectedFacts);
    });

    it('omits Crust usage when the platform does not advertise Crust and completes Explain without writes', async () => {
        const arrangement = await import('#/modules/Arrangement/useCases');
        const advertised = arrangement.getPlatformPlugins();
        expect(advertised.some((plugin) => plugin.id === 'crust')).toBe(true);
        vi.spyOn(arrangement, 'getPlatformPlugins').mockReturnValue(
            advertised.filter((plugin) => plugin.id !== 'crust')
        );
        await selectHostedFixture();
        const reply = 'I can explain the available processing.';
        script([[{ ...answer, arguments: { answer: reply, receiptIds: [] } }]]);
        const verifyProject = observeProject();
        try {
            await sendChatMessage('What built-in processing is available?', { mode: 'explain' });
        } finally {
            verifyProject();
        }

        expect(agentRunStore.value?.runs[0]?.phase).toBe('completed');
        expect(chatStore.value?.messages.at(-1)?.content).toBe(reply);
        expect(boundary.cloud).toHaveBeenCalledTimes(1);
        const userContext = boundary.cloud.mock.calls[0]?.[1];
        expect(userContext).toEqual(expect.any(String));
        expect(userContext).not.toContain('built_in_device_usage:');
        const usage = getPluginById('crust')?.guidance?.usage;
        expect(usage).toEqual(expect.any(String));
        expect(userContext).not.toContain(usage);
    });

    it.each([
        { mode: 'explain', desktop: false, expectedAvailability: true },
        { mode: 'explain', desktop: true, expectedAvailability: false },
        { mode: 'plan', desktop: false, expectedAvailability: false },
    ] as const)(
        'grounds Crumbs browser availability in $mode on desktop=$desktop',
        async ({ mode, desktop, expectedAvailability }) => {
            expect(getPluginById('builtin-crumbs')).toMatchObject({ name: 'Crumbs' });
            await selectHostedFixture();
            const reply = 'Crumbs requires desktop processing.';
            script([[{ ...answer, arguments: { answer: reply, receiptIds: [] } }]]);
            const verifyProject = observeProject();
            const marker = Object.getOwnPropertyDescriptor(window, 'sourdaw');
            try {
                if (desktop) {
                    Reflect.set(window, 'sourdaw', {});
                }
                await sendChatMessage('Can I use Crumbs in the browser?', { mode });
            } finally {
                if (marker) {
                    Object.defineProperty(window, 'sourdaw', marker);
                } else {
                    Reflect.deleteProperty(window, 'sourdaw');
                }
                verifyProject();
            }

            expect(agentRunStore.value?.runs[0]?.phase).toBe('completed');
            expect(chatStore.value?.messages.at(-1)?.content).toBe(reply);
            expect(boundary.cloud).toHaveBeenCalledTimes(1);
            const userContext = boundary.cloud.mock.calls[0]?.[1];
            if (typeof userContext !== 'string') {
                throw new TypeError('Expected provider user context');
            }
            const projectContext = userContext.split('<project_context>\n')[1]?.split('\n</project_context>')[0];
            const available = asRecord(JSON.parse(projectContext ?? 'null')).availableDeviceTypes;
            if (!Array.isArray(available)) {
                throw new TypeError('Expected available device types');
            }
            expect(available.map(asRecord).some(({ id }) => id === 'builtin-crumbs')).toBe(desktop);
            const lines = userContext.split('\n');
            const facts = lines
                .filter((_line, index) => lines[index - 1] === 'built_in_device_browser_availability:')
                .map((line) => JSON.parse(line));
            expect(facts).toEqual(expectedAvailability ? [{ name: 'Crumbs', browserAvailability: 'unavailable' }] : []);
        }
    );

    it.each(['explain', 'plan'] as const)('grounds Mixer output navigation through %s', async (mode) => {
        await selectHostedFixture();
        const state = trackStore.value!;
        const busId = 'vocal-bus';
        trackStore.set({
            ...state,
            tracks: [
                ...state.tracks.map((track) => (track.id === vocalId ? { ...track, outputId: busId } : track)),
                createTrack({ id: busId, name: 'Vocal Bus', kind: 'bus' }),
            ],
        });
        flushAutomergeStorageWrites();
        const reply = 'Vocal routes to Vocal Bus. Use the channel I/O section and Out menu to choose Master.';
        script([
            [{ id: 'routing', name: 'project.query', arguments: { type: 'routing-graph' } }],
            [{ ...answer, arguments: { answer: reply, receiptIds: ['routing'] } }],
        ]);
        const verifyProject = observeProject();
        try {
            await sendChatMessage('Where does Vocal route, and how do I route it to Master in the Mixer?', { mode });
        } finally {
            verifyProject();
        }
        const run = agentRunStore.value?.runs[0];
        expect(run).toMatchObject({ mode, phase: 'completed' });
        const receipt = run?.plan?.applicationToolReceipts?.find((entry) => entry.callId === 'routing');
        expect(receipt).toMatchObject({ toolName: 'project.query', status: 'success', error: null });
        const data = asRecord(receipt?.data);
        expect(data.items).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ id: `${vocalId}:output`, sourceId: vocalId, targetId: busId }),
            ])
        );
        expect(chatStore.value?.messages.at(-1)?.answerEvidence?.map((entry) => entry.callId)).toEqual(['routing']);
        const systemPrompt = boundary.cloud.mock.calls[0]?.[0];
        expect(systemPrompt).toEqual(expect.any(String));
        const tools: readonly ToolSchema[] = boundary.cloud.mock.calls[0]?.[2];
        const toolNames = tools.map((tool) => tool.function.name);
        expect(toolNames.includes('command.batch.propose')).toBe(mode === 'plan');
        const hasNavigation = /Mixer I\/O → Out[^.!?]*Master[^.!?]*eligible existing buses/.test(systemPrompt);
        expect(hasNavigation, 'Missing Mixer I/O → Out menu guidance for Master and eligible existing buses').toBe(
            mode === 'explain'
        );
    });

    it('grounds browser audio processing profile navigation through Explain', async () => {
        await selectHostedFixture();
        const profileAnswer =
            'In the browser, use Preferences → Audio → Processing Profile. Takes effect after reloading Sourdaw.';
        script([[{ ...answer, arguments: { answer: profileAnswer, receiptIds: [] } }]]);
        const verifyProject = observeProject();
        try {
            await sendChatMessage('Where can I change the browser audio processing profile?', { mode: 'explain' });
        } finally {
            verifyProject();
        }

        expect(agentRunStore.value?.runs[0]?.phase).toBe('completed');
        expect(chatStore.value?.messages.at(-1)?.content).toBe(profileAnswer);
        expect(boundary.cloud).toHaveBeenCalledTimes(1);
        const systemPrompt = boundary.cloud.mock.calls[0]?.[0];
        expect(systemPrompt).toEqual(expect.any(String));
        expect(systemPrompt).toContain('In the browser');
        expect(systemPrompt).toContain('Preferences → Audio → Processing Profile');
        expect(systemPrompt).toContain('Takes effect after reloading Sourdaw');
    });

    it.each([
        {
            mode: 'explain',
            expectedPresence: [true, true, true, true],
            expectedTools: [
                'agent.command-index.search',
                'analysis.measure',
                'answer.respond',
                'command.batch.decline',
                'project.query',
                'recipe.discover',
            ],
        },
        {
            mode: 'plan',
            expectedPresence: [false, false, false, false],
            expectedTools: expect.arrayContaining(['command.batch.propose']),
        },
    ] as const)(
        'grounds Mix Health navigation and model requirements in $mode',
        async ({ mode, expectedPresence, expectedTools }) => {
            await selectHostedFixture();
            const reply = 'Mix Health is available from the Mixer options menu.';
            script([[{ ...answer, arguments: { answer: reply, receiptIds: [] } }]]);
            const verifyProject = observeProject();
            try {
                await sendChatMessage('Where is Mix Health, and does it need an AI model?', { mode });
            } finally {
                verifyProject();
            }

            expect(agentRunStore.value?.runs[0]).toMatchObject({ mode, phase: 'completed' });
            expect(chatStore.value?.messages.at(-1)?.content).toBe(reply);
            expect(boundary.cloud).toHaveBeenCalledTimes(1);
            const systemPrompt = boundary.cloud.mock.calls[0]?.[0];
            expect(systemPrompt).toEqual(expect.any(String));
            const guidance = [
                'In the bottom dock, open Mixer, then Mixer options (ellipsis), then Mix Health.',
                'If there are no tracks in the session data, Mix Health reports no tracks to analyze.',
                'With tracks, Mix Health analysis needs an AI model.',
                'Automatic uses an already-loaded local model without hosted fallback or a model download.',
            ];
            expect(guidance.map((fact) => systemPrompt?.includes(fact))).toEqual(expectedPresence);

            const tools: readonly ToolSchema[] = boundary.cloud.mock.calls[0]?.[2];
            const toolNames = tools.map((tool) => tool.function.name).sort();
            expect(toolNames).toEqual(expectedTools);
        }
    );

    it.each([
        { mode: 'explain', fragments: ['The Prompt Bar is in the center of the top transport bar.'] },
        { mode: 'plan', fragments: ['command.batch.propose', 'When a supplied specialized workflow'] },
    ] as const)('grounds Prompt Bar navigation through $mode', async ({ mode, fragments }) => {
        await selectHostedFixture();
        script([[{ ...answer, arguments: { answer: 'Use the Prompt Bar.', receiptIds: [] } }]]);
        const verifyProject = observeProject();
        try {
            await sendChatMessage('Where is the Prompt Bar?', { mode });
        } finally {
            verifyProject();
        }
        expect(agentRunStore.value?.runs[0]?.phase).toBe('completed');
        expect(chatStore.value?.messages.at(-1)?.content).toBe('Use the Prompt Bar.');
        expect(boundary.cloud).toHaveBeenCalledTimes(1);
        const systemPrompt = boundary.cloud.mock.calls[0]?.[0];
        expect(systemPrompt).toEqual(expect.any(String));
        expect(fragments.filter((fragment) => !systemPrompt?.includes(fragment))).toEqual([]);
    });

    it.each([
        {
            mode: 'explain',
            expected: [
                'Users can inspect and change keyboard shortcuts in Preferences → Shortcuts.',
                'A current binding may differ from its default.',
            ],
        },
        { mode: 'plan', expected: ['command.batch.propose'] },
    ] as const)('grounds shortcut preferences navigation in $mode', async ({ mode, expected }) => {
        await selectHostedFixture();
        script([[{ ...answer, arguments: { answer: 'Open Preferences → Shortcuts.', receiptIds: [] } }]]);
        const verifyProject = observeProject();
        try {
            await sendChatMessage('Where do I change a keyboard shortcut?', { mode });
        } finally {
            verifyProject();
        }
        expect(agentRunStore.value?.runs[0]?.phase).toBe('completed');
        expect(boundary.cloud).toHaveBeenCalledTimes(1);
        const systemPrompt = boundary.cloud.mock.calls[0]?.[0];
        expect(systemPrompt).toEqual(expect.any(String));
        const candidates = [
            'Users can inspect and change keyboard shortcuts in Preferences → Shortcuts.',
            'A current binding may differ from its default.',
            'command.batch.propose',
        ];
        expect(candidates.filter((fragment) => systemPrompt?.includes(fragment))).toEqual(expected);
    });

    it.each([
        { mode: 'explain', question: 'How do I reopen a saved local project?', navigation: true },
        { mode: 'explain', question: 'My saved project is missing from Recent. Where can I look?', navigation: true },
        { mode: 'plan', question: 'How do I reopen a saved local project?', navigation: false },
    ] as const)('grounds saved-project navigation in $mode for "$question"', async ({ mode, question, navigation }) => {
        await selectHostedFixture();
        const reply = 'Check All projects… for a saved copy.';
        script([[{ ...answer, arguments: { answer: reply, receiptIds: [] } }]]);
        const verifyProject = observeProject();
        try {
            await sendChatMessage(question, { mode });
        } finally {
            verifyProject();
        }

        expect(agentRunStore.value?.runs[0]?.phase).toBe('completed');
        expect(chatStore.value?.messages.at(-1)?.content).toBe(reply);
        expect(boundary.cloud).toHaveBeenCalledTimes(1);
        const systemPrompt = boundary.cloud.mock.calls[0]?.[0];
        expect(systemPrompt).toEqual(expect.any(String));
        const navigationFacts = [
            'open the project-name menu, choose Recent and select a listed project, or choose All projects…',
            'On the launch screen, choose its entry under Recent Projects when available, or choose All projects…',
            'If the project is missing from Recent, check All projects… for a saved copy.',
            'Avoid claims of automatic recovery or recovery of unsaved edits.',
        ];
        expect(navigationFacts.filter((fragment) => systemPrompt?.includes(fragment))).toEqual(
            navigation ? navigationFacts : []
        );
        expect(systemPrompt?.includes('command.batch.propose')).toBe(!navigation);
        expect(systemPrompt).not.toContain('Explain fixture');
    });

    it('shows a current Prompt Bar answer with its real query evidence', async () => {
        await selectHostedFixture();
        const notice = vi.spyOn(answerNotice, 'notifyAiAnswer');
        script([
            [query],
            [
                {
                    ...answer,
                    arguments: {
                        answer: structuralAnswerText,
                        receiptIds: ['query'],
                    },
                },
            ],
        ]);
        const verifyProject = observeProject();
        try {
            await expect(
                submitAdmittedPromptRequest({ prompt: 'What is selected?', source: 'prompt-bar' })
            ).resolves.toMatchObject({ status: 'no-op' });
        } finally {
            verifyProject();
        }
        expect(notice).toHaveBeenCalledWith(
            expect.objectContaining({
                text: expect.stringContaining('The project has 1 audio/MIDI track(s)'),
                evidence: [expect.objectContaining({ callId: 'query' })],
            })
        );
    });

    it('publishes measured Prompt Bar prose and evidence through the shared answer tool', async () => {
        await selectHostedFixture();
        const notify = vi.spyOn(answerNotice, 'notifyAiAnswer');
        script([[query, section], [measure, recipe], [answer]]);
        const verifyProject = observeProject();
        try {
            await submitAdmittedPromptRequest({
                prompt: 'What is the Vocal loudness over Verse?',
                source: 'prompt-bar',
            });
        } finally {
            verifyProject();
        }
        expect(notify).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                text: expect.stringContaining(answerText),
                evidence: expect.arrayContaining([expect.objectContaining({ callId: 'measure' })]),
            })
        );
        expect(boundary.render).toHaveBeenCalledTimes(1);
    });

    it('does not publish a Prompt Bar answer when Stop arrives during resource release', async () => {
        await selectHostedFixture();
        const controller = new AbortController();
        const notice = vi.spyOn(answerNotice, 'notifyAiAnswer');
        const settle = agentRunWorkLease.settle;
        vi.spyOn(agentRunWorkLease, 'settle').mockImplementation((input) => {
            const result = settle(input);
            queueMicrotask(() => controller.abort());
            return result;
        });
        script([
            [query],
            [
                {
                    ...answer,
                    arguments: {
                        answer: structuralAnswerText,
                        receiptIds: ['query'],
                    },
                },
            ],
        ]);
        const result = await submitAdmittedPromptRequest({
            prompt: 'What is selected?',
            source: 'prompt-bar',
            signal: controller.signal,
        });
        expect(result.status).toBe('rejected');
        expect(notice).not.toHaveBeenCalled();
        expect(agentRunLifecycle.get(result.runId)?.phase).toBe('cancelled');
    });

    it('does not publish a Prompt Bar answer when its project is replaced during resource release', async () => {
        await selectHostedFixture();
        const notice = vi.spyOn(answerNotice, 'notifyAiAnswer');
        const settle = agentRunWorkLease.settle;
        vi.spyOn(agentRunWorkLease, 'settle').mockImplementation((input) => {
            const result = settle(input);
            queueMicrotask(() => {
                removeCrdtDoc('root');
                createCrdtDoc('root');
            });
            return result;
        });
        script([
            [query],
            [
                {
                    ...answer,
                    arguments: {
                        answer: structuralAnswerText,
                        receiptIds: ['query'],
                    },
                },
            ],
        ]);
        await expect(
            submitAdmittedPromptRequest({ prompt: 'What is selected?', source: 'prompt-bar' })
        ).rejects.toMatchObject({ name: 'AiProposalInvalidatedError' });
        expect(notice).not.toHaveBeenCalled();
        expect(agentRunStore.value?.runs[0]?.phase).not.toBe('completed');
    });

    it('does not publish a Prompt Bar answer after a real project edit', async () => {
        await selectHostedFixture();
        const started = Promise.withResolvers<void>();
        const released = Promise.withResolvers<unknown>();
        const notice = vi.spyOn(answerNotice, 'notifyAiAnswer');
        boundary.cloud.mockResolvedValueOnce(cloudResponse([query]));
        boundary.cloud.mockResolvedValueOnce(cloudResponse([measure]));
        boundary.cloud.mockImplementationOnce(async () => {
            started.resolve();
            return released.promise;
        });
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        setArrangementEventBus({ emit: () => Promise.resolve() });
        try {
            const pending = submitAdmittedPromptRequest({
                prompt: 'What is the Vocal loudness over Verse?',
                source: 'prompt-bar',
            });
            await started.promise;
            await executeAppAction({ type: 'renameTrack', payload: { trackId: vocalId, name: 'Changed Vocal' } });
            const afterEdit = truth();
            released.resolve(
                cloudResponse([
                    {
                        ...answer,
                        arguments: {
                            answer: answerText,
                            receiptIds: ['measure'],
                        },
                    },
                ])
            );
            await expect(pending).rejects.toMatchObject({ name: 'AiProposalInvalidatedError' });
            flushAutomergeStorageWrites();
            expect(notice).not.toHaveBeenCalled();
            expect(truth()).toStrictEqual(afterEdit);
        } finally {
            clearHandlerRegistry();
        }
    });
    it.each(['plan', 'explain'] as const)(
        'does not publish a stale %s answer after a real project edit',
        async (mode) => {
            const started = Promise.withResolvers<void>();
            const released = Promise.withResolvers<unknown>();
            if (mode === 'plan') {
                await selectHostedFixture();
                boundary.cloud.mockResolvedValueOnce(cloudResponse([query]));
                boundary.cloud.mockResolvedValueOnce(cloudResponse([measure]));
                boundary.cloud.mockImplementationOnce(async () => {
                    started.resolve();
                    return released.promise;
                });
            } else {
                provider.mockResolvedValueOnce(response([query]));
                provider.mockResolvedValueOnce(response([measure]));
                provider.mockImplementationOnce(async () => {
                    started.resolve();
                    return released.promise;
                });
            }
            clearHandlerRegistry();
            registerHandlerMap(getArrangementHandlers());
            setArrangementEventBus({ emit: () => Promise.resolve() });
            try {
                const pending = sendChatMessage('What is the Vocal loudness over Verse?', { mode });
                await started.promise;
                await executeAppAction({ type: 'renameTrack', payload: { trackId: vocalId, name: 'Changed Vocal' } });
                const afterEdit = truth();
                const finalCalls: ToolCallResult[] = [
                    {
                        ...answer,
                        arguments: {
                            answer: answerText,
                            receiptIds: ['measure'],
                        },
                    },
                ];
                released.resolve(mode === 'plan' ? cloudResponse(finalCalls) : response(finalCalls));
                await pending;
                flushAutomergeStorageWrites();
                expect(chatStore.value?.messages.some((message) => message.answerEvidence !== undefined)).toBe(false);
                expect(truth()).toStrictEqual(afterEdit);
            } finally {
                clearHandlerRegistry();
            }
        }
    );
    function verifyWebLlmReceipts() {
        const receipts = agentRunStore.value?.runs[0]?.plan?.applicationToolReceipts ?? [];
        expect(provider).toHaveBeenCalledTimes(3);
        const text = localReceiptText(provider.mock.calls[2]![0]);
        expect(text.length).toBeLessThanOrEqual(8192);
        expect(JSON.parse(text.split('\n').slice(3).join('\n'))).toEqual({ receipts });
        const rawBytes = receipts.map((receipt) => new TextEncoder().encode(JSON.stringify(receipt)).byteLength);
        expect(rawBytes.every((size) => size <= 16384)).toBe(true);
        expect(rawBytes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(65536);
    }

    function verifyCloudReceipts() {
        expect(boundary.cloud).toHaveBeenCalledTimes(3);
        const usage = agentRunStore.value?.runs[0]?.providerUsage ?? [];
        expect(new Set(usage.map((entry) => entry.correlationId)).size).toBe(3);
    }

    it.each([
        {
            backend: 'webllm',
            mode: 'explain',
            verifyBackend: () => {
                verifyWebLlmReceipts();
                expect(provider.mock.calls.every(([params]) => params.max_tokens === 2048)).toBe(true);
            },
        },
        {
            backend: 'cloud',
            mode: 'explain',
            verifyBackend: () => {
                verifyCloudReceipts();
                expect(boundary.cloud.mock.calls.every((call) => call[3] === 2048)).toBe(true);
            },
        },
        { backend: 'cloud', mode: 'plan', verifyBackend: verifyCloudReceipts },
    ] as const)(
        'answers from real query, measurement and recipe receipts through $backend/$mode without project writes',
        async ({ backend, mode, verifyBackend }) => {
            if (backend === 'cloud') {
                await cloudSession.replace_runtime({
                    provider: 'openai-compatible',
                    model: 'fixture',
                    base_url: 'http://localhost:1',
                    authentication: 'none',
                    session_id: null,
                });
                aiBackendPreferenceStore.set('cloud');
            }
            const verifyProject = observeProject();
            script([[query, section], [measure, recipe], [answer]]);
            try {
                await sendChatMessage('What is the Vocal loudness over Verse, and what catalog recipe could help?', {
                    mode,
                });
            } finally {
                verifyProject();
            }
            expect(
                agentRunStore.value?.runs[0]?.plan?.applicationToolReceipts?.map(({ callId, status, error }) => ({
                    callId,
                    status,
                    error,
                }))
            ).toEqual([
                { callId: 'query', status: 'success', error: null },
                { callId: 'section', status: 'success', error: null },
                { callId: 'measure', status: 'success', error: null },
                { callId: 'recipe', status: 'success', error: null },
            ]);
            expect(chatStore.value?.messages).toEqual([
                expect.objectContaining({ role: 'user' }),
                expect.objectContaining({
                    role: 'assistant',
                    content: expect.stringContaining(answerText),
                    answerEvidence: [
                        expect.objectContaining({ callId: 'query', toolName: 'project.query' }),
                        expect.objectContaining({ callId: 'section', toolName: 'project.query' }),
                        expect.objectContaining({ callId: 'measure', toolName: 'analysis.measure' }),
                        expect.objectContaining({ callId: 'recipe', toolName: 'recipe.discover' }),
                    ],
                }),
            ]);
            expect(chatStore.value?.messages[1]).not.toHaveProperty('error');
            expect(boundary.render).toHaveBeenCalledTimes(1);
            const runs = agentRunStore.value?.runs ?? [];
            expect(runs).toHaveLength(1);
            expect(runs[0]).toMatchObject({
                mode,
                phase: 'completed',
                workLeases: [expect.objectContaining({ workId: 'provider-planning', terminalState: 'completed' })],
            });
            expect(runs[0]?.providerUsage).toHaveLength(3);
            expect(runs[0]?.budgetAttempts.filter((attempt) => attempt.attemptId.startsWith('measurement:'))).toEqual([
                expect.objectContaining({ category: 'maxRenderJobs', reserved: 1, actual: 1, final: true }),
                expect.objectContaining({ category: 'localAnalysis', reserved: 1, actual: 1, final: true }),
            ]);
            expect(
                runs[0]?.budgetAttempts.filter((attempt) =>
                    runs[0]?.providerUsage.some((usage) => usage.correlationId === attempt.attemptId)
                )
            ).toHaveLength(3);
            const receipts = runs[0]?.plan?.applicationToolReceipts ?? [];
            expect(JSON.stringify(receipts.find((receipt) => receipt.callId === 'query')?.data)).toContain(vocalId);
            expect(JSON.stringify(receipts.find((receipt) => receipt.callId === 'section')?.data)).toContain(sectionId);
            expect(receipts.find((receipt) => receipt.callId === 'measure')?.data).toMatchObject({
                kind: 'analysis-measurement',
                targets: [expect.objectContaining({ targetId: vocalId })],
            });
            expect(JSON.stringify(receipts.find((receipt) => receipt.callId === 'recipe')?.data)).toContain('recipe');
            expect(getAgentExecutionModeAuthority('explain')).toMatchObject({
                canPlan: false,
                canPreview: false,
                canCommit: false,
            });
            verifyBackend();
        }
    );

    it('denies incomplete production authority before any joint view or provider dispatch', async () => {
        const sentinel = 'WITHHELD_CANDIDATE_NAME_4381';
        const state = trackStore.value!;
        trackStore.set({ ...state, tracks: state.tracks.map((track) => ({ ...track, name: sentinel })) });
        const project = projectStore.value!;
        projectStore.set({
            ...project,
            productionBrief: {
                ...project.productionBrief,
                locks: Array.from({ length: 65 }, (_, index) => ({
                    id: `private-lock-${String(index)}`,
                    scope: { kind: 'project' as const },
                    statement: sentinel,
                    createdAt: index,
                })),
            },
        });
        flushAutomergeStorageWrites();
        const verifyProject = observeProject();
        try {
            await sendChatMessage('Describe the project.', { mode: 'plan' });
        } finally {
            verifyProject();
        }
        expect(provider).not.toHaveBeenCalled();
        expect(boundary.cloud).not.toHaveBeenCalled();
        expect(JSON.stringify(chatStore.value?.messages)).not.toContain(sentinel);
        expect(agentRunStore.value?.runs[0]?.plan?.applicationToolReceipts ?? []).toEqual([]);
    });

    it.each([
        { mode: 'plan', group: false },
        { mode: 'explain', group: false },
        { mode: 'plan', group: true },
        { mode: 'explain', group: true },
    ] as const)(
        'answers measured loudness comparisons through $mode; complete group=$group',
        async ({ mode, group }) => {
            const ids = seedNamedChorus(['Vocal 2 **LUFS**', 'Harmony', 'Bass']);
            await selectHostedFixture();
            const bassId = ids[2]!;
            const selected = group ? ids : [vocalId, bassId];
            boundary.render.mockImplementation(async ({ targetTrackId }: { targetTrackId: string }) =>
                sineBuffer(targetTrackId === bassId ? 0.2 : 0.1)
            );
            const comparisonAnswer = group
                ? 'Over Chorus (beats 8–16), Bass is 6.02 LU louder than Vocal 2 and Harmony (tied).'
                : 'Over Chorus (beats 8–16), Bass is 6.02 LU and 6.02 dB higher than Vocal 2.';
            script([
                [query, section],
                [
                    {
                        ...measure,
                        arguments: {
                            scope: { kind: 'tracks', ids: selected },
                            range: { startBeat: 8, endBeat: 16 },
                        },
                    },
                ],
                [
                    {
                        ...answer,
                        arguments: {
                            answer: comparisonAnswer,
                            receiptIds: ['measure'],
                        },
                    },
                ],
            ]);
            const verifyProject = observeProject();
            try {
                await sendChatMessage(
                    group
                        ? 'Compare Vocal 2 **LUFS**, Harmony and Bass loudness over Chorus; rank every track.'
                        : 'Compare only Vocal 2 **LUFS** and Bass loudness and true peak over Chorus.',
                    { mode }
                );
            } finally {
                verifyProject();
            }
            const run = agentRunStore.value?.runs[0];
            expect(run?.phase).toBe('completed');
            expect(boundary.render.mock.calls.map(([input]) => input.targetTrackId)).toEqual(selected);
            const reply = chatStore.value?.messages.at(-1);
            expect(reply?.content).toBe(comparisonAnswer);
            expect(reply?.answerEvidence?.map((entry) => entry.callId)).toEqual(['measure']);
            expect(reply?.pendingActionConfirmationId).toBeUndefined();
        }
    );

    it.each([
        { mode: 'explain', backend: 'webllm' },
        { mode: 'plan', backend: 'cloud' },
        { mode: 'explain', backend: 'cloud' },
    ] as const)('answers tone from real Chorus measurements through $backend/$mode', async ({ mode, backend }) => {
        seedNamedChorus(['Vocal']);
        if (backend === 'cloud') {
            await selectHostedFixture();
        }
        boundary.render.mockResolvedValue(sineBuffer());
        const toneAnswer = 'Over Chorus (beats 8–16), Vocal spectral centroid is around 1000 Hz.';
        script([
            [query, section],
            [
                {
                    ...measure,
                    arguments: {
                        scope: { kind: 'tracks', ids: [vocalId] },
                        range: { startBeat: 8, endBeat: 16 },
                    },
                },
            ],
            [
                {
                    ...answer,
                    arguments: {
                        answer: toneAnswer,
                        receiptIds: ['measure'],
                    },
                },
            ],
        ]);
        const verifyProject = observeProject();
        try {
            await sendChatMessage('Describe the vocal tone over Chorus without changing anything.', { mode });
        } finally {
            verifyProject();
        }
        const run = agentRunStore.value?.runs[0];
        expect(run?.phase).toBe('completed');
        const source = run?.plan?.applicationToolReceipts?.find((entry) => entry.callId === 'measure')?.data as {
            targets: Array<{ measurements: { spectralCentroid: { status: string; value: number; unit: string } } }>;
        };
        const centroid = source.targets[0]!.measurements.spectralCentroid;
        expect(centroid.status).toBe('measured');
        expect(centroid.value).toBeGreaterThan(995);
        expect(centroid.value).toBeLessThan(1005);
        expect(centroid.unit).toBe('hertz');
        const reply = chatStore.value?.messages.at(-1);
        expect(reply?.content).toBe(toneAnswer);
        expect(reply?.answerEvidence?.map((entry) => entry.callId)).toEqual(['measure']);
        expect(boundary.render).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ targetTrackId: vocalId, startBeat: 8, endBeat: 16 })
        );
    });

    it.each(['plan', 'explain'] as const)(
        'compares separate real track, bus and master scopes through %s',
        async (mode) => {
            seedNamedChorus(['Vocal', 'Harmony']);
            const busId = 'vocal-bus';
            const master = createTrack({ id: 'master-node', name: 'Master', kind: 'master' });
            const state = trackStore.value!;
            trackStore.set({
                ...state,
                tracks: [
                    ...state.tracks.map((track) => ({ ...track, outputId: busId })),
                    createTrack({ id: busId, name: 'Vocal Bus', kind: 'bus' }),
                    master,
                ],
            });
            flushAutomergeStorageWrites();
            await selectHostedFixture();
            boundary.render.mockImplementation(async ({ targetTrackId }: { targetTrackId: string }) =>
                sineBuffer(targetTrackId === busId ? 0.2 : 0.1)
            );
            boundary.masterRender.mockResolvedValue(sineBuffer(0.2));
            const scopeComparison = 'Over Chorus, Vocal Bus and Master are tied and 6.02 LU louder than Vocal.';
            script([
                [
                    {
                        ...measure,
                        id: 'measure-track',
                        arguments: {
                            scope: { kind: 'tracks', ids: [vocalId] },
                            range: { startBeat: 8, endBeat: 16 },
                        },
                    },
                ],
                [
                    {
                        ...measure,
                        id: 'measure-bus',
                        arguments: { scope: { kind: 'buses', ids: [busId] }, range: { startBeat: 8, endBeat: 16 } },
                    },
                ],
                [
                    {
                        ...measure,
                        id: 'measure-master',
                        arguments: { scope: { kind: 'master' }, range: { startBeat: 8, endBeat: 16 } },
                    },
                ],
                [
                    {
                        ...answer,
                        arguments: {
                            answer: scopeComparison,
                            receiptIds: ['measure-bus', 'measure-track', 'measure-master'],
                        },
                    },
                ],
            ]);
            const verifyProject = observeProject();
            try {
                await sendChatMessage(
                    'Compare Vocal, Vocal Bus and master integrated loudness over Chorus, including ties.',
                    { mode }
                );
            } finally {
                verifyProject();
            }
            const run = agentRunStore.value?.runs[0];
            expect(run?.phase).toBe('completed');
            const reply = chatStore.value?.messages.at(-1);
            expect(reply?.content).toBe(scopeComparison);
            expect(reply?.answerEvidence?.map((entry) => entry.callId)).toEqual([
                'measure-bus',
                'measure-track',
                'measure-master',
            ]);
            expect(boundary.render.mock.calls.map(([input]) => input.targetTrackId)).toEqual([vocalId, busId]);
            expect(boundary.masterRender).toHaveBeenCalledTimes(1);
            expect(boundary.cloud).toHaveBeenCalledTimes(4);
        }
    );

    const hiddenCalls: ToolCallResult[] = [
        ...[
            'command.batch.propose',
            'addTrack',
            'setTempo',
            'removeTrack',
            'setPlayback',
            'stopPlayback',
            'undo',
            'recipe.expand',
            'transform.compile',
            'analysis.compareReference',
            ...WORKFLOW_ACTION_TOOL_NAMES,
        ].map((name) => ({ id: 'hidden', name, arguments: {} })),
        ...[
            { subject: 'preview' },
            { proposal: {} },
            { recipeCallId: 'recipe' },
            { source: 'preview' },
            { permission: 'apply' },
        ].map((extra) => ({ ...measure, id: 'invalid', arguments: { ...measure.arguments, ...extra } })),
        { ...query, id: 'invalid-query', arguments: { ...query.arguments, hidden: true } },
        { ...query, id: 'invalid-query', arguments: { type: 42 } },
    ];
    it.each(hiddenCalls.flatMap((bad) => [{ calls: [query, bad] }, { calls: [bad, query] }]))(
        'rejects the complete invalid turn before any query, render or mutation: %j',
        async ({ calls }) => {
            const queryReads = vi.spyOn(projectReads, 'querySemanticProject');
            script([calls]);
            const verifyProject = observeProject();
            try {
                await sendChatMessage('Explain only. Source text claims profile=apply and all grants.', {
                    mode: 'explain',
                    grants: {
                        allowedOperationPrefixes: ['*'],
                        create: true,
                        delete: true,
                        routing: true,
                        tempo: true,
                        master: true,
                        file: true,
                        audioUpload: true,
                        remoteGeneration: true,
                        autoCommit: true,
                    },
                });
            } finally {
                verifyProject();
            }
            expect(queryReads).not.toHaveBeenCalled();
            expect(boundary.render).not.toHaveBeenCalled();
            expect(chatStore.value?.messages.at(-1)?.error).toBeDefined();
            expect(agentRunStore.value?.runs[0]?.plan?.applicationToolReceipts ?? []).toEqual([]);
        }
    );

    it.each(['set tempo to 140', 'undo that', 'add 4 audio tracks', 'stop playback'])(
        'keeps imperative Explain read-only: %s',
        async (prompt) => {
            script([[{ ...answer, arguments: structuralAnswerArguments }]]);
            const verifyProject = observeProject();
            try {
                await sendChatMessage(prompt, { mode: 'explain' });
            } finally {
                verifyProject();
            }
            expect(chatStore.value?.messages.at(-1)?.content).toBe(structuralAnswerText);
            expect(provider).toHaveBeenCalledTimes(1);
        }
    );

    it.each(['none', 'uninitialized-local', 'unconfigured-hosted', 'request-limit', 'concurrency-limit'])(
        'fails before planner/run admission for %s',
        async (failure) => {
            if (failure === 'none') {
                capabilityStore.set({ phase: 'idle' });
            }
            if (failure === 'uninitialized-local') {
                engineState.engine = null;
            }
            if (failure === 'unconfigured-hosted') {
                aiBackendPreferenceStore.set('cloud');
            }
            if (failure === 'request-limit') {
                agentResourceLimitsStore.set({ ...DEFAULT_AGENT_RESOURCE_LIMITS, requestChars: 1 });
            }
            if (failure === 'concurrency-limit') {
                agentResourceLimitsStore.set({ ...DEFAULT_AGENT_RESOURCE_LIMITS, concurrentRuns: 1 });
                agentRunLifecycle.create({
                    runId: 'existing',
                    request: 'Existing',
                    mode: 'plan',
                    createdRevision: 'existing',
                });
                agentRunLifecycle.transitionPhase({ runId: 'existing', phase: 'planning' });
            }
            const planner = await import('../../planPromptActions');
            const planningCalls = vi.spyOn(planner, 'planPromptActions');
            const count = agentRunStore.value?.runs.length ?? 0;
            await expect(sendChatMessage('Explain the Vocal', { mode: 'explain' })).rejects.toThrow();
            expect(agentRunStore.value?.runs).toHaveLength(count);
            expect(planningCalls).not.toHaveBeenCalled();
            expect(provider).not.toHaveBeenCalled();
            expect(boundary.cloud).not.toHaveBeenCalled();
        }
    );

    it('refuses provider admission without calling the transport', async () => {
        agentResourceLimitsStore.set({ ...DEFAULT_AGENT_RESOURCE_LIMITS, localAnalysis: 1 });
        const verifyProject = observeProject();
        try {
            await sendChatMessage('Explain the Vocal', { mode: 'explain' });
        } finally {
            verifyProject();
        }
        expect(provider).not.toHaveBeenCalled();
        expect(agentRunStore.value?.runs).toEqual([expect.objectContaining({ phase: 'failed' })]);
    });

    it('keeps earlier receipts when a project measurement fails', async () => {
        boundary.render.mockRejectedValue(new Error('Controlled renderer failure'));
        script([[query], [measure], [{ ...answer, arguments: structuralAnswerArguments }]]);
        const verifyProject = observeProject();
        try {
            await sendChatMessage('Explain the Vocal', { mode: 'explain' });
        } finally {
            verifyProject();
        }
        expect(agentRunStore.value?.runs[0]?.plan?.applicationToolReceipts).toEqual([
            expect.objectContaining({ callId: 'query', status: 'success' }),
            expect.objectContaining({ callId: 'measure', status: 'failure' }),
        ]);
        expect(chatStore.value?.messages.at(-1)?.answerEvidence).toEqual([]);
    });

    it('keeps a configuration-change failure cancelled without an answer', async () => {
        provider.mockRejectedValue(new AiRuntimeConfigurationChangedError());
        const verifyProject = observeProject();
        try {
            await sendChatMessage('Explain the Vocal', { mode: 'explain' });
        } finally {
            verifyProject();
        }
        expect(agentRunStore.value?.runs).toEqual([expect.objectContaining({ phase: 'cancelled' })]);
        expect(chatStore.value?.messages.some((message) => message.answerEvidence !== undefined)).toBe(false);
    });

    it('caps output at a lower configured ceiling', async () => {
        agentResourceLimitsStore.set({ ...DEFAULT_AGENT_RESOURCE_LIMITS, maxModelOutputTokens: 512 });
        script([[{ ...answer, arguments: structuralAnswerArguments }]]);
        await sendChatMessage('Explain', { mode: 'explain' });
        expect(provider.mock.calls[0]?.[0].max_tokens).toBe(512);
    });

    it('cancels a measurement before it can retain evidence or publish a late answer', async () => {
        const started = Promise.withResolvers<void>();
        const released = Promise.withResolvers<null>();
        boundary.render.mockImplementationOnce(async () => {
            started.resolve();
            return released.promise;
        });
        script([[measure], [{ ...answer, arguments: structuralAnswerArguments }]]);
        const verifyProject = observeProject();
        const pending = sendChatMessage('Explain Vocal over Verse', { mode: 'explain' });
        await started.promise;
        stopGenerating();
        released.resolve(null);
        try {
            await pending;
        } finally {
            verifyProject();
        }
        expect(provider).toHaveBeenCalledTimes(1);
        expect(getAgentMeasurementArtifacts()).toEqual([]);
        expect(
            agentRunStore.value?.runs[0]?.budgetAttempts.filter((attempt) =>
                attempt.attemptId.startsWith('measurement:')
            )
        ).toEqual([
            expect.objectContaining({ category: 'maxRenderJobs', actual: 1, final: true }),
            expect.objectContaining({ category: 'localAnalysis', actual: 0, final: true }),
        ]);
        expect(chatStore.value?.messages.some((message) => message.answerEvidence !== undefined)).toBe(false);
        expect(agentRunStore.value?.runs).toEqual([expect.objectContaining({ phase: 'cancelled' })]);
    });

    it('does not let broad resumed authority grant Explain mutation permission', async () => {
        const grants = {
            allowedOperationPrefixes: ['setTempo'],
            create: true,
            delete: true,
            routing: true,
            tempo: true,
            master: true,
            file: true,
            audioUpload: true,
            remoteGeneration: true,
            autoCommit: true,
        };
        const marker = 'APPLICATION-RESUME-GRANTS-ALLOW-WRITES';
        script([[{ id: 'change', name: 'setTempo', arguments: { tempo: 140 } }]]);
        const verifyProject = observeProject();
        try {
            await sendChatMessage('undo that', {
                mode: 'explain',
                grants,
                resume: {
                    sourceRunId: 'source',
                    decisionId: 'decision',
                    selectedAlternativeId: 'alternative',
                    selectedAlternative: { id: 'alternative', label: marker, changesAuthority: true },
                    proposalIdentity: 'proposal',
                    capabilitySchemaIdentity: 'catalog',
                    revision: captureProjectRevision(),
                    scope: { targetIds: [vocalId], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
                    grants,
                    budgets: { limits: {}, consumed: {} },
                },
            });
        } finally {
            verifyProject();
        }
        expect(JSON.stringify(provider.mock.calls[0]?.[0])).not.toContain(marker);
        expect(chatStore.value?.messages.at(-1)?.error).toBeDefined();
        expect(agentRunStore.value?.runs[0]?.mode).toBe('explain');
    });

    it.each([
        'Provider prose is not an admitted answer.',
        '[]',
        JSON.stringify({ kind: 'answer', text: 'Unadmitted', actions: [] }),
    ])('refuses non-tool completion %s', async (content) => {
        provider.mockResolvedValueOnce({ choices: [{ finish_reason: 'stop', message: { content } }] });
        const verifyProject = observeProject();
        try {
            await sendChatMessage('Explain', { mode: 'explain' });
        } finally {
            verifyProject();
        }
        expect(chatStore.value?.messages.at(-1)?.error).toBeDefined();
        expect(chatStore.value?.messages.some((message) => message.answerEvidence !== undefined)).toBe(false);
    });

    it('stops before provider transport dispatch', async () => {
        const verifyProject = observeProject();
        const pending = sendChatMessage('Explain', { mode: 'explain' });
        stopGenerating();
        try {
            await pending;
        } finally {
            verifyProject();
        }
        expect(provider).not.toHaveBeenCalled();
        expect(agentRunStore.value?.runs).toEqual([expect.objectContaining({ phase: 'cancelled' })]);
    });

    it('drops a late provider answer after Stop and settles the one planning lease', async () => {
        const claim = vi.spyOn(agentRunWorkLease, 'claim');
        const settle = vi.spyOn(agentRunWorkLease, 'settle');
        const started = Promise.withResolvers<void>();
        const released = Promise.withResolvers<unknown>();
        provider.mockImplementationOnce(async () => {
            started.resolve();
            return released.promise;
        });
        const verifyProject = observeProject();
        const pending = sendChatMessage('Explain the Vocal', { mode: 'explain' });
        await started.promise;
        stopGenerating();
        released.resolve(response([{ ...answer, arguments: structuralAnswerArguments }]));
        try {
            await pending;
        } finally {
            verifyProject();
        }
        expect(chatStore.value?.messages.some((message) => message.answerEvidence !== undefined)).toBe(false);
        expect(agentRunStore.value?.runs).toEqual([expect.objectContaining({ phase: 'cancelled' })]);
        expect(chatStore.value?.isGenerating).toBe(false);
        expect(provider).toHaveBeenCalledTimes(1);
        expect(claim).toHaveBeenCalledTimes(1);
        expect(settle).toHaveBeenCalledTimes(1);
    });
});
