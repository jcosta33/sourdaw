import { act, cleanup, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import { fadingPhraseInNoise, PHRASE_SAMPLE_RATE } from '#/helpers/__tests__/phraseSignals';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { markerStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getArrangementHandlers,
    reserveNextTrackColorForCommand,
    setArrangementEventBus,
} from '#/modules/Arrangement/useCases';
import * as audioAnalysisUseCases from '#/modules/AudioAnalysis/useCases';
import { removeTrackStrip } from '#/modules/AudioEngine/useCases';
import { agentMeasurementArtifactStore } from '#/modules/AudioRendering/stores';
import * as audioRenderingUseCases from '#/modules/AudioRendering/useCases';
import {
    clearAgentMeasurementArtifacts,
    getAgentAuditionPair,
    retainAgentAuditionPair,
} from '#/modules/AudioRendering/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    commandTrackDefaultsPort,
    executeAppAction,
    parseVersionedCommandBatchEnvelope,
    resetActionReplayAuthority,
    undo,
} from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { digest } from '#/utils/canonicalDigest';
import { type AppAction } from '#/utils/handlerContract';

import { ANALYSIS_MEASURE_MAX_TARGETS } from '../../models/AnalysisMeasureLimits';
import { type AnalysisMeasureRead } from '../../models/AnalysisMeasureRead';
import { type HostedTurnHistory } from '../../models/HostedTurnHistory';
import { type IntentResult } from '../../models/IntentResult';
import { MeasuredPreviewAudition } from '../../presentations/views/MeasuredPreviewAudition';
import { agentRunStore } from '../../stores/agentRunStore';
import { chatStore } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    getPendingActionConfirmation,
    pendingActionConfirmationStore,
} from '../../stores/pendingActionConfirmationStore';
import { tryPresetMatch } from '../../transformers/promptParser/parsing';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import { persistPromptActionConfirmation } from '../agentRequestOrchestration/persistPromptActionConfirmation';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { APPLICATION_OWNED_TOOL_LOOP_LIMITS, runApplicationOwnedToolLoop } from '../applicationOwnedToolLoop';
import { bindMeasuredPreviewToBatch } from '../bindMeasuredPreviewToBatch';
import { compileAgentActionExecution } from '../compileAgentActionExecution';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import * as batchDigest from '../digestCommandBatchContent';
import { executeAnalysisMeasure } from '../executeAnalysisMeasure';
import { executeRecipeExpansion } from '../executeRecipeExpansion';
import { getAgentApprovalView } from '../getAgentApprovalView';
import { getMeasuredPreviewAuditionView } from '../getMeasuredPreviewAuditionView';
import { getProjectContext } from '../getProjectContext';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { measureAuditionLoudness } from '../measureAuditionLoudness';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { parsePromptToActions } from '../parsePromptToActions';
import { readConfirmationAdoptedRecipes } from '../readConfirmationAdoptedRecipes';
import { reproposePendingChatActions } from '../reproposePendingChatActions';
import { resolveMeasuredPreviewAudition } from '../resolveMeasuredPreviewAudition';
import { startMeasuredPreviewAudition } from '../startMeasuredPreviewAudition';
import { submitAdmittedPromptRequest } from '../submitAdmittedPromptRequest';

import {
    configureAiWorkflowCommandPreflightFixture,
    resetAiWorkflowCommandPreflightFixture,
} from './aiWorkflowCommandPreflightFixture';
import { metricGoalAudioBuffer } from './metricGoalWorkflowFixture';
import { moveTrackFader, seedSavableProject, writeProjectSave } from './projectSaveFixture';

registerDeviceEnginePorts();
registerSupportingServicePorts();

// Live device strips added by confirmPendingChatActions construct filter, compressor, panner and
// shaper nodes and close their meter worklet ports on teardown.
vi.hoisted(() => {
    const OriginalAudioContext = globalThis.AudioContext;
    const createAudioParam = (value: number) => ({
        value,
        setValueAtTime: () => undefined,
        linearRampToValueAtTime: () => undefined,
        exponentialRampToValueAtTime: () => undefined,
        setTargetAtTime: () => undefined,
        cancelScheduledValues: () => undefined,
    });
    const createNode = () => ({
        connect: (destination: unknown) => destination,
        disconnect: () => undefined,
    });
    function AudioContextWithDeviceNodes(options?: AudioContextOptions): AudioContext {
        const context = new OriginalAudioContext(options);
        return Object.assign(context, {
            currentTime: 0,
            createStereoPanner: () => ({ ...createNode(), pan: createAudioParam(0) }),
            createBiquadFilter: () => ({
                ...createNode(),
                type: 'lowpass',
                frequency: createAudioParam(350),
                Q: createAudioParam(1),
                gain: createAudioParam(0),
                detune: createAudioParam(0),
            }),
            createDynamicsCompressor: () => ({
                ...createNode(),
                threshold: createAudioParam(-24),
                knee: createAudioParam(30),
                ratio: createAudioParam(12),
                attack: createAudioParam(0.003),
                release: createAudioParam(0.25),
                reduction: 0,
            }),
            createWaveShaper: () => ({ ...createNode(), curve: null, oversample: 'none' }),
        });
    }
    Object.defineProperty(globalThis, 'AudioContext', {
        configurable: true,
        writable: true,
        value: AudioContextWithDeviceNodes,
    });
    const OriginalAudioWorkletNode = globalThis.AudioWorkletNode;
    class AudioWorkletNodeWithClosablePort extends OriginalAudioWorkletNode {
        constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
            super(context, name, options);
            if (typeof this.port.close !== 'function') {
                Object.defineProperty(this.port, 'close', { configurable: true, value: () => undefined });
            }
        }
    }
    Object.defineProperty(globalThis, 'AudioWorkletNode', {
        configurable: true,
        writable: true,
        value: AudioWorkletNodeWithClosablePort,
    });
});

// Only the engine's render boundary is replaced: compilation, grounding, the isolated preview,
// target resolution and the measurement figures are the real ones.
const engine = vi.hoisted(() => ({
    renderOffline: vi.fn(),
    renderOfflineInput: vi.fn(),
    renderTrackSubgraphOffline: vi.fn(),
    updateDeviceParam: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    renderOffline: engine.renderOffline,
    renderOfflineInput: engine.renderOfflineInput,
    renderTrackSubgraphOffline: engine.renderTrackSubgraphOffline,
    updateDeviceParam: engine.updateDeviceParam,
}));

// The provider's turns are scripted; every turn's tools run through the real planning loop.
vi.mock('../llmOrchestration/inference', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../llmOrchestration/inference')>()),
    generateToolPlanningOutcome: vi.fn(),
}));

vi.mock('../../transformers/promptParser/parsing', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../transformers/promptParser/parsing')>()),
    tryPresetMatch: vi.fn(),
}));

const SAMPLE_RATE = 48_000;
const PROMPT = 'make the drums punchier and measure it';
const DRUMS_GAIN_ID = 'drums-gain';
const BASS_GAIN_ID = 'bass-gain';
const DRUMS_SCOPE = { kind: 'tracks', ids: ['drums'] };
const RUN_ID = 'run-preview';
const ASSISTANT_ID = 'assistant-preview';
const RANGE = { startBeat: 0, endBeat: 8 };

type SubgraphRequest = {
    renderTracks: readonly Track[];
    trackId?: string;
    targetTrackId?: string;
    startBeat?: number;
    endBeat?: number;
};

const DRUMS_TRIM_ID = 'drums-trim';
const DRUMS_LEVAIN_ID = 'drums-levain';
const DEVICE_NAMES: Readonly<Record<string, string>> = {
    [DRUMS_GAIN_ID]: 'Drums Gain',
    [DRUMS_TRIM_ID]: 'Drums Trim',
    [BASS_GAIN_ID]: 'Bass Gain',
};

function gainDevice(id: string): Track['devices'][number] {
    return {
        id,
        name: DEVICE_NAMES[id] ?? id,
        type: 'builtin-gain',
        bypassed: false,
        parameterValues: { 'gain-level': 0 },
    };
}

function levainDevice(): Track['devices'][number] {
    return {
        id: DRUMS_LEVAIN_ID,
        name: 'Levain',
        type: 'levain',
        bypassed: false,
        parameterValues: { humanize: 0, ensembleTiming: 0 },
    };
}

/** One list item setting the named gain device's level, selected by name as a provider does. */
function lowerGain(deviceId: string, value: number) {
    return {
        id: `lower-${deviceId}`,
        name: 'setDeviceParameter',
        arguments: { paramId: 'gain-level', value },
        selector: {
            targetArgument: 'deviceId',
            entity: 'device',
            where: { name: DEVICE_NAMES[deviceId] ?? deviceId },
            quantity: { unit: 'targets', exactly: 1 },
        },
    };
}

/** A semantic command list as `analysis.measure` takes it for a preview. */
type Proposal = { schemaVersion: number; items: readonly Readonly<Record<string, unknown>>[] };

function proposalOf(...items: ReturnType<typeof lowerGain>[]): Proposal {
    return { schemaVersion: 1, items };
}

/** `durationSeconds` of a 1 kHz sine at `amplitude`, stereo by default. */
function sineBuffer(
    amplitude: number,
    sampleRate = SAMPLE_RATE,
    durationSeconds = 2,
    numberOfChannels = 2
): AudioBuffer {
    const length = sampleRate * durationSeconds;
    const channel = new Float32Array(length);
    for (let frame = 0; frame < length; frame++) {
        channel[frame] = amplitude * Math.sin((2 * Math.PI * 1_000 * frame) / sampleRate);
    }
    return {
        sampleRate,
        length,
        numberOfChannels,
        duration: durationSeconds,
        getChannelData: () => channel,
    } as unknown as AudioBuffer;
}

/**
 * A stand-in renderer that honours what it is handed: the drums sound at their fader gain times
 * every gain device's level, so a preview that lowers a device renders quieter.
 */
function renderSubgraph(request: SubgraphRequest, seconds = 2): Promise<AudioBuffer> {
    const track = request.renderTracks.find((candidate) => candidate.id === 'drums');
    const levelDb = (track?.devices ?? []).reduce(
        (total, device) => total + (device.parameterValues['gain-level'] ?? 0),
        0
    );
    return Promise.resolve(sineBuffer(0.5 * (track?.gain ?? 1) * 10 ** (levelDb / 20), SAMPLE_RATE, seconds));
}

function drumsLevel(): number | undefined {
    return trackStore.value?.tracks
        .find((track) => track.id === 'drums')
        ?.devices.find((device) => device.id === DRUMS_GAIN_ID)?.parameterValues['gain-level'];
}

function previewDependencies() {
    return {
        context: getProjectContext(),
        prompt: PROMPT,
        runId: 'run-preview',
        readCreativeAuthority: () => undefined,
    };
}

function measure(args: Record<string, unknown>, revision = captureProjectRevision()): Promise<AnalysisMeasureRead> {
    const context = getProjectContext();
    return executeAnalysisMeasure({
        call: { name: 'analysis.measure', arguments: args },
        callId: 'measure-1',
        turn: 1,
        projectRevision: revision,
        sections: context.sections ?? [],
        preview: previewDependencies(),
    });
}

function previewArgs(proposal: Proposal, metrics: readonly string[] = ['integratedLoudness']) {
    return { scope: DRUMS_SCOPE, range: RANGE, metrics, subject: 'preview', proposal };
}

/** One planning loop: a preview measurement, then a proposal adopting it by call id. */
function measureThenAdopt(proposal: Proposal, loopRevision: string) {
    const revision = captureProjectRevision();
    const context = getProjectContext();
    const requestTurn = vi
        .fn()
        .mockResolvedValueOnce({
            status: 'complete' as const,
            toolCalls: [{ id: 'measure-1', name: 'analysis.measure', arguments: previewArgs(proposal) }],
        })
        .mockResolvedValueOnce({
            status: 'complete' as const,
            toolCalls: [
                {
                    id: 'propose-1',
                    name: 'command.batch.propose',
                    arguments: { commands: [], compiledCallIds: ['measure-1'] },
                },
            ],
        });
    return runApplicationOwnedToolLoop({
        loopId: 'loop-preview',
        terminalToolNames: new Set(['command.batch.propose', 'command.batch.decline']),
        requestTurn,
        measurement: {
            toolName: 'analysis.measure',
            revision: loopRevision,
            execute: (call, { callId, turn }) =>
                executeAnalysisMeasure({
                    call,
                    callId,
                    turn,
                    projectRevision: revision,
                    sections: context.sections ?? [],
                    preview: previewDependencies(),
                }),
        },
    });
}

/** A hosted run's provider turns: interpret the request, measure the preview, propose exactly it. */
function scriptMeasureThenAdoptTurns(
    revision: string,
    proposal: Proposal,
    metrics?: readonly string[],
    plan?: Record<string, unknown>,
    range: typeof RANGE | { sectionId: string } = RANGE
): void {
    const proposalArgs: Record<string, unknown> = { commands: [], compiledCallIds: ['measure-1'] };
    if (plan !== undefined) {
        proposalArgs.plan = plan;
    }
    const call = {
        ...measureCallFor('measure-1', proposal, metrics),
        arguments: { ...previewArgs(proposal, metrics), range },
    };
    scriptTurns(revision, [[call], [proposeCall(proposalArgs)]]);
}

function previewPlanFor(targetIds: readonly string[]) {
    return {
        semantic: { classification: 'simple', uncertainty: [] },
        objective: PROMPT,
        constraints: [],
        scope: { targetIds: [...targetIds], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
        capabilityIds: [],
        assetIds: [],
        alternatives: [],
        validationStrategy: [],
        stoppingConditions: [],
    };
}

/** Each scripted turn in order. */
function scriptTurns(
    _revision: string,
    turns: ReadonlyArray<ToolCallResult[]>,
    _criterion: 'unsupported' | 'match' = 'unsupported',
    _prompt = PROMPT
): void {
    const planning = vi.mocked(generateToolPlanningOutcome);
    for (const toolCalls of turns) {
        planning.mockResolvedValueOnce({
            status: 'complete',
            toolCalls,
            proposal: null,
            providerTurn: { provider: 'openai', assistantItems: null },
        });
    }
}

function measureCallFor(id: string, proposal: Proposal, metrics?: readonly string[]): ToolCallResult {
    return { id, name: 'analysis.measure', arguments: previewArgs(proposal, metrics) };
}

function proposeCall(args: Record<string, unknown>): ToolCallResult {
    return { id: 'propose-1', name: 'command.batch.propose', arguments: args };
}

function recipePreviewCall(id = 'measure-recipe'): ToolCallResult {
    return {
        id,
        name: 'analysis.measure',
        arguments: {
            scope: DRUMS_SCOPE,
            range: RANGE,
            metrics: ['integratedLoudness'],
            subject: 'preview',
            recipeCallId: 'expand-1',
        },
    };
}

function recipeExpansionCall(): ToolCallResult {
    return {
        id: 'expand-1',
        name: 'recipe.expand',
        arguments: {
            recipeId: 'drums-punchy',
            targetId: 'drums',
            values: [{ step: 0, paramId: 'comp-threshold', value: -18 }],
        },
    };
}

function scriptRecipePreview(revision: string, commands: ReadonlyArray<Readonly<Record<string, unknown>>> = []) {
    const expansionCalls: ToolCallResult[] = [recipeExpansionCall()];
    if (commands.length > 0) {
        expansionCalls.push({
            id: 'discover-extra',
            name: 'agent.catalog.discover',
            arguments: { category: 'command', names: ['setDeviceParameter'] },
        });
    }
    scriptTurns(revision, [
        expansionCalls,
        [recipePreviewCall()],
        [proposeCall({ commands, compiledCallIds: ['measure-recipe'] })],
    ]);
}

function measureRecipe(options: Pick<Parameters<typeof executeAnalysisMeasure>[0], 'signal' | 'admit'> = {}) {
    const revision = captureProjectRevision();
    const preview = previewDependencies();
    const expansion = executeRecipeExpansion({
        call: recipeExpansionCall(),
        callId: 'expand-1',
        turn: 1,
        ordinal: 1,
        context: preview.context,
        revision,
    });
    if (expansion.commands === null || expansion.recipe === null) {
        throw new Error('Expected recipe expansion');
    }
    return executeAnalysisMeasure({
        call: recipePreviewCall(),
        callId: 'measure-recipe',
        turn: 2,
        projectRevision: revision,
        sections: [],
        preview: {
            ...preview,
            retainedCompilations: [
                {
                    kind: 'recipe',
                    callId: 'expand-1',
                    revision,
                    commands: expansion.commands,
                    recipe: expansion.recipe,
                },
            ],
        },
        ...options,
    });
}

/** The drums-trim edit a turn adds beside the measured preview. */
const TRIM_EDIT = { deviceId: DRUMS_TRIM_ID, paramId: 'gain-level', value: -12 };

/** Plan, persist for approval, and read the measured preview the approval shows. */
async function approvalMeasuredPreview(revision: string) {
    const planned = await parsePromptToActions({
        prompt: PROMPT,
        context: getProjectContext(),
        projectRevision: revision,
    });
    const failedReads = (planned.applicationToolReceipts ?? []).flatMap((receipt) =>
        receipt.error === null ? [] : [receipt.error.safeMessage]
    );
    expect({ rejection: planned.rejectionReason ?? null, failedReads }).toEqual({ rejection: null, failedReads: [] });
    const confirmationId = persistForApproval(planned, revision);
    return { planned, confirmationId, measuredPreview: getAgentApprovalView({ confirmationId })?.measuredPreview };
}

/** Persist a planned result for approval as the prompt route does, under a run that is planning. */
function persistForApproval(
    planned: IntentResult,
    revision: string,
    prompt = PROMPT,
    retainReceipts = false,
    affectedIds: string[] = ['drums']
): string {
    agentRunLifecycle.create({ runId: RUN_ID, request: prompt, mode: 'apply', createdRevision: null, createdAt: 1 });
    agentRunLifecycle.transitionPhase({ runId: RUN_ID, phase: 'planning' });
    if (retainReceipts) {
        const run = agentRunLifecycle.get(RUN_ID);
        if (run === null || planned.applicationToolReceipts === undefined) {
            throw new TypeError('Expected run and receipts');
        }
        agentRunLifecycle.recordApplicationToolEvidence({
            runId: RUN_ID,
            summary: 'Measured candidates',
            applicationToolReceipts: planned.applicationToolReceipts,
            revision,
            scope: run.scope,
            grants: run.grants,
            budgets: run.budgets,
        });
    }
    const group = { groupId: 'group-preview', groupLabel: 'Punchier drums' };
    const actionLabels = planned.actions.map((action) => action.type);
    const compiled = compileAgentActionExecution({
        actions: planned.actions,
        metricGoalState: planned.metricGoalState,
        actionCommandGraph: planned.actionCommandGraph,
        actionLabels,
        group,
        intent: prompt,
        projectRevision: revision,
        runId: RUN_ID,
        context: getProjectContext(),
        requiresConfirmation: true,
    });
    if (compiled.agentApproval === null) {
        throw new Error('Expected the batch to wait for approval.');
    }
    const parsedCommandBatch = parseVersionedCommandBatchEnvelope(
        compiled.commandBatch.serialized,
        compiled.commandBatch.authority
    );
    if (parsedCommandBatch.status === 'invalid') {
        throw new Error(parsedCommandBatch.reason);
    }
    const confirmationId = persistPromptActionConfirmation({
        runId: RUN_ID,
        prompt,
        assistantMessageId: ASSISTANT_ID,
        actions: planned.actions,
        actionLabels,
        commandEnvelopes: compiled.commandEnvelopes,
        commandBatch: compiled.commandBatch,
        agentApproval: compiled.agentApproval,
        metricGoalState: compiled.metricGoalState,
        affectedIds,
        protectedUnchanged: [],
        measuredPreview: planned.measuredPreview,
        executionMode: 'atomic',
        group,
        projectRevision: revision,
        parsedCommandBatch,
        content: 'Punchier drums',
    });
    if (confirmationId === null) {
        throw new Error('Expected the proposal to be retained for approval.');
    }
    return confirmationId;
}

function commandIdsOf(confirmationId: string): string[] {
    const commandBatch = getPendingActionConfirmation(confirmationId)?.approvalSnapshot.commandBatch;
    if (commandBatch === undefined) {
        throw new Error('Expected the confirmation to carry a command batch.');
    }
    const parsed = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
    if (parsed.status === 'invalid') {
        throw new Error(parsed.reason);
    }
    return parsed.envelope.commands.map((command) => command.commandId);
}

beforeEach(() => {
    fillCommandRegisteredPorts();
    configureAiWorkflowCommandPreflightFixture();
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('preview measurement test');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    registerHandlerMap(getAutomationHandlers());
    setArrangementEventBus({ emit: () => Promise.resolve() });
    // A palette that advances on every draw, as the session's does.
    let drawnColors = 0;
    commandTrackDefaultsPort.setTrackColorProvider(() => `#00000${String((drawnColors += 1) % 10)}`);
    clearUndoHistory();
    resetActionReplayAuthority();
    trackStore.set({
        tracks: [
            createTrack({ id: 'master', name: 'Master', kind: 'master' }),
            {
                ...createTrack({ id: 'drums', name: 'Drums', kind: 'audio' }),
                devices: [gainDevice(DRUMS_GAIN_ID), gainDevice(DRUMS_TRIM_ID)],
            },
            { ...createTrack({ id: 'bass', name: 'Bass', kind: 'audio' }), devices: [gainDevice(BASS_GAIN_ID)] },
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    transportStore.set({ ...defaultTransportState, tempo: 120 });
    flushAutomergeStorageWrites();
    clearAgentMeasurementArtifacts();
    engine.renderOffline.mockReset().mockResolvedValue(sineBuffer(0.5));
    engine.renderOfflineInput.mockReset().mockResolvedValue(sineBuffer(0.5));
    engine.renderTrackSubgraphOffline.mockReset().mockImplementation(renderSubgraph);
    engine.updateDeviceParam.mockReset();
    vi.mocked(generateToolPlanningOutcome).mockReset();
    vi.mocked(tryPresetMatch).mockReturnValue([]);
    clearPendingActionConfirmations();
    agentRunLifecycle.clear();
    chatStore.set({
        messages: [{ id: ASSISTANT_ID, role: 'assistant', content: 'Planning', timestamp: 1 }],
        isGenerating: false,
        enableReasoning: true,
        chatMode: 'prompt',
    });
});

afterEach(() => {
    markerStore.set({ markers: [], sections: [] });
    vi.restoreAllMocks();
    clearPendingActionConfirmations();
    agentRunLifecycle.clear();
    resetAiWorkflowCommandPreflightFixture();
    clearHandlerRegistry();
    clearUndoHistory();
    resetActionReplayAuthority();
    clearAgentMeasurementArtifacts();
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    projectStore.set(structuredClone(defaultProjectStoreState));
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
});

// The first case in the file loads the whole request path cold, so 5 s left no room on a busy machine.
const COLD_REQUEST_PATH_TIMEOUT_MS = 20_000;

describe('receipt-backed retained audition through the admitted prompt caller', () => {
    it.each(['prompt-bar', 'preset'] as const)(
        'preserves genuine planner proof through %s and refuses missing or foreign receipts',
        async (source) => {
            const revision = captureProjectRevision();
            const history = structuredClone(undoHistoryStore.value);
            scriptMeasureThenAdoptTurns(
                revision,
                proposalOf(lowerGain(DRUMS_GAIN_ID, -6)),
                undefined,
                previewPlanFor([DRUMS_GAIN_ID])
            );
            const result = await submitAdmittedPromptRequest({ prompt: PROMPT, source, requiresConfirmation: true });
            expect(result.status).toBe('awaiting-approval');
            if (result.status !== 'awaiting-approval') {
                throw new Error(`Actual prompt admission failed: ${result.status}`);
            }
            const input = { confirmationId: result.confirmationId, targetId: 'drums' };
            const resolved = resolveMeasuredPreviewAudition(input);
            expect(resolved.status).toBe('available');
            if (resolved.status !== 'available') {
                throw new Error(resolved.reason);
            }
            expect(resolved.baseline.buffer).not.toBe(resolved.preview.buffer);
            expect(resolved.baseline.gain).toBeCloseTo(10 ** (-6 / 20), 2);
            expect(resolved.preview.gain).toBe(1);
            expect(getAgentApprovalView({ confirmationId: result.confirmationId })?.canConfirm).toBe(true);
            expect(resolveMeasuredPreviewAudition({ ...input, selectedIntentGroupIds: [] }).status).toBe('unavailable');
            const view = getMeasuredPreviewAuditionView({ confirmationId: result.confirmationId });
            expect(view.targets[0]).toMatchObject({ targetId: 'drums', available: true });
            expect(JSON.stringify(view)).not.toContain('contentAddress');
            expect(JSON.stringify(view)).not.toContain('getChannelData');
            const run = agentRunLifecycle.get(result.runId);
            if (run?.plan === null || run?.plan === undefined) {
                throw new Error('The actual admitted caller must persist a plan.');
            }
            const applicationToolReceipts = run.plan.applicationToolReceipts;
            expect(applicationToolReceipts).toBeDefined();
            if (applicationToolReceipts === undefined) {
                throw new Error('The admitted measurement must persist its application tool receipts.');
            }
            expect(
                applicationToolReceipts.some(
                    (receipt) => receipt.callId === 'measure-1' && receipt.status === 'success'
                )
            ).toBe(true);
            for (const receipts of [
                [],
                applicationToolReceipts.map((receipt) => ({ ...receipt, callId: 'foreign-measurement' })),
            ]) {
                agentRunStore.update((state) => {
                    if (!state) {
                        return state;
                    }
                    return {
                        ...state,
                        runs: state.runs.map((candidate) => {
                            if (candidate.runId === result.runId && candidate.plan !== null) {
                                return { ...candidate, plan: { ...candidate.plan, applicationToolReceipts: receipts } };
                            }
                            return candidate;
                        }),
                    };
                });
                expect(resolveMeasuredPreviewAudition(input).status).toBe('unavailable');
            }
            agentRunStore.update((state) => {
                if (!state) {
                    return state;
                }
                return {
                    ...state,
                    runs: state.runs.map((candidate) => {
                        if (candidate.runId === run.runId) {
                            return run;
                        }
                        return candidate;
                    }),
                };
            });
            expect(resolveMeasuredPreviewAudition(input).status).toBe('available');
            const confirmation = getPendingActionConfirmation(result.confirmationId);
            const goals = metricGoalStateCodec(confirmation?.approvalSnapshot.metricGoalState);
            if (confirmation === null || goals === null) {
                throw new Error('Missing actual bound proof.');
            }
            const forged = {
                ...goals,
                proofs: goals.proofs.map((proof) => ({
                    ...proof,
                    preview: {
                        ...proof.preview,
                        targets: proof.preview.targets.map((target) => {
                            if (target.audition === undefined) {
                                return target;
                            }
                            return {
                                ...target,
                                audition: {
                                    ...target.audition,
                                    baseline: {
                                        ...target.audition.baseline,
                                        artifact: { contentAddress: target.audition.preview.artifact.contentAddress },
                                    },
                                },
                            };
                        }),
                    },
                })),
            };
            pendingActionConfirmationStore.update((state) => {
                if (!state) {
                    return state;
                }
                return {
                    ...state,
                    confirmations: state.confirmations.map((entry) => {
                        if (entry.id === confirmation.id) {
                            return {
                                ...entry,
                                approvalSnapshot: {
                                    ...entry.approvalSnapshot,
                                    metricGoalState: JSON.stringify(forged),
                                },
                            };
                        }
                        return entry;
                    }),
                };
            });
            await expect(
                startMeasuredPreviewAudition({ ...input, side: 'baseline', surface: 'agent-workspace' })
            ).resolves.toMatchObject({
                status: 'unavailable',
            });
            pendingActionConfirmationStore.update((state) => {
                if (!state) {
                    return state;
                }
                return {
                    ...state,
                    confirmations: state.confirmations.map((entry) => {
                        if (entry.id === confirmation.id) {
                            return confirmation;
                        }
                        return entry;
                    }),
                };
            });
            const expired = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60 * 60 * 1_000);
            try {
                expect(getAgentApprovalView({ confirmationId: result.confirmationId })?.freshness.status).toBe(
                    'current'
                );
                const retained = goals.proofs.at(-1)?.preview.targets[0]?.audition;
                if (retained === undefined) {
                    throw new Error('Missing genuine retained audition pair.');
                }
                expect(
                    getAgentAuditionPair({
                        baselineAddress: retained.baseline.artifact.contentAddress,
                        previewAddress: retained.preview.artifact.contentAddress,
                    })
                ).toBeNull();
                await expect(
                    startMeasuredPreviewAudition({ ...input, side: 'preview', surface: 'agent-workspace' })
                ).resolves.toMatchObject({
                    status: 'unavailable',
                });
            } finally {
                expired.mockRestore();
            }
            clearAgentMeasurementArtifacts();
            await expect(
                startMeasuredPreviewAudition({ ...input, side: 'baseline', surface: 'agent-workspace' })
            ).resolves.toMatchObject({
                status: 'unavailable',
            });
            expect(drumsLevel()).toBe(0);
            expect(captureProjectRevision()).toBe(revision);
            expect(undoHistoryStore.value).toEqual(history);
        },
        COLD_REQUEST_PATH_TIMEOUT_MS
    );

    it('keeps the measured pair audible after a save, and refuses it once a fader moves, saved or not', async () => {
        seedSavableProject();
        const revision = captureProjectRevision();
        scriptMeasureThenAdoptTurns(
            revision,
            proposalOf(lowerGain(DRUMS_GAIN_ID, -6)),
            undefined,
            previewPlanFor([DRUMS_GAIN_ID])
        );
        const result = await submitAdmittedPromptRequest({
            prompt: PROMPT,
            source: 'prompt-bar',
            requiresConfirmation: true,
        });
        if (result.status !== 'awaiting-approval') {
            throw new Error(`Actual prompt admission failed: ${result.status}`);
        }
        const input = { confirmationId: result.confirmationId, targetId: 'drums' };
        expect(resolveMeasuredPreviewAudition(input).status).toBe('available');

        await writeProjectSave();

        expect(captureProjectRevision()).not.toBe(revision);
        expect(getAgentApprovalView({ confirmationId: result.confirmationId })?.freshness.status).toBe('current');
        expect(resolveMeasuredPreviewAudition(input).status).toBe('available');
        expect(getMeasuredPreviewAuditionView({ confirmationId: result.confirmationId }).targets[0]).toMatchObject({
            targetId: 'drums',
            available: true,
        });

        moveTrackFader('bass', 0.5);
        await writeProjectSave();

        expect(resolveMeasuredPreviewAudition(input)).toEqual({
            status: 'unavailable',
            reason: 'Measure the exact current proposal before auditioning it.',
        });
    });
});

const NO_AUDIO_KEPT = {
    status: 'unavailable',
    reason: 'No audio is kept for this comparison. You can still confirm, or ask for the change again to hear it.',
};

/** A 1 kHz sine holding `verse` for four seconds, then `chorus` for the last two. */
function verseThenChorus(verse: number, chorus: number): AudioBuffer {
    const unit = sineBuffer(1, SAMPLE_RATE, 6).getChannelData(0);
    const channel = unit.map((sample, frame) => sample * (frame < 4 * SAMPLE_RATE ? verse : chorus));
    return {
        sampleRate: SAMPLE_RATE,
        length: channel.length,
        numberOfChannels: 2,
        duration: 6,
        getChannelData: () => channel,
    } as unknown as AudioBuffer;
}

/** The integrated loudness of one side as it plays: its kept samples at its gain. */
function playedLoudness(side: { buffer: AudioBuffer; gain: number }): number {
    const channels = Array.from({ length: side.buffer.numberOfChannels }, (_unused, channel) =>
        side.buffer.getChannelData(channel).map((sample) => sample * side.gain)
    );
    const loudness = measureAuditionLoudness({
        sampleRate: side.buffer.sampleRate,
        length: side.buffer.length,
        numberOfChannels: side.buffer.numberOfChannels,
        duration: side.buffer.duration,
        getChannelData: (channel: number) => channels[channel],
    } as unknown as AudioBuffer);
    if (typeof loudness !== 'number') {
        throw new TypeError('The played side has no finite loudness.');
    }
    return loudness;
}

/** Keeps a card's pair again as a preview of many more targets would: `seconds` of each stereo side. */
function keepAsExcerpt(input: { confirmationId: string; targetId: string }, seconds: number): void {
    const whole = keptPair(input);
    const kept = agentMeasurementArtifactStore.value?.artifacts ?? [];
    const render = (buffer: AudioBuffer) => {
        const artifact = kept.find((candidate) => candidate.buffer === buffer);
        if (artifact === undefined) {
            throw new Error('The resolved buffer is not a kept artifact.');
        }
        return { contentAddress: artifact.contentAddress, buffer };
    };
    const bytes = 2 * seconds * SAMPLE_RATE * 2 * Float32Array.BYTES_PER_ELEMENT;
    retainAgentAuditionPair({
        candidates: [{ baseline: render(whole.baseline.buffer), preview: render(whole.preview.buffer) }],
        sourceRevision: whole.revision,
        pairsSharing: (256 * 1024 * 1024) / bytes,
        readLoudness: measureAuditionLoudness,
    });
}

async function proposeAuditionedDrums(level = -6, range: typeof RANGE | { sectionId: string } = RANGE) {
    scriptMeasureThenAdoptTurns(
        captureProjectRevision(),
        proposalOf(lowerGain(DRUMS_GAIN_ID, level)),
        undefined,
        previewPlanFor([DRUMS_GAIN_ID]),
        range
    );
    const result = await submitAdmittedPromptRequest({
        prompt: PROMPT,
        source: 'prompt-bar',
        requiresConfirmation: true,
    });
    if (result.status !== 'awaiting-approval') {
        throw new Error(`Actual prompt admission failed: ${result.status}`);
    }
    return { confirmationId: result.confirmationId, targetId: 'drums' };
}

function keptPair(input: { confirmationId: string; targetId: string }) {
    const resolved = resolveMeasuredPreviewAudition(input);
    if (resolved.status !== 'available') {
        throw new Error(resolved.reason);
    }
    return resolved;
}

/** Stands in for retention's excerpt: the named kept render now holds only these frames of the measured one. */
function cutKeptRender(buffer: AudioBuffer, firstFrame: number, frameCount: number): void {
    const artifacts = agentMeasurementArtifactStore.value?.artifacts ?? [];
    const cut = artifacts.map((artifact) => {
        if (artifact.buffer !== buffer) {
            return artifact;
        }
        const { sampleRate, channelCount } = artifact;
        const excerpt = sineBuffer(0.5, sampleRate, frameCount / sampleRate, channelCount);
        return { ...artifact, firstFrame, buffer: excerpt };
    });
    agentMeasurementArtifactStore.set({ artifacts: cut });
}

function rewriteAuditionRange(
    input: { confirmationId: string },
    range: { startBeat: number; endBeat: number; sectionId: string | null },
    changeReceipt: boolean
): void {
    const confirmation = getPendingActionConfirmation(input.confirmationId);
    const goals = metricGoalStateCodec(confirmation?.approvalSnapshot.metricGoalState);
    const run = confirmation === null ? null : agentRunLifecycle.get(confirmation.runId);
    if (confirmation === null || goals === null || run?.plan === null || run?.plan === undefined) {
        throw new Error('Missing genuinely admitted measurement.');
    }
    const plan = run.plan;
    if (plan.applicationToolReceipts === undefined) {
        throw new Error('Missing admitted measurement receipts.');
    }
    const receipts = plan.applicationToolReceipts.map((receipt) => {
        if (!changeReceipt || receipt.toolName !== 'analysis.measure') {
            return receipt;
        }
        if (typeof receipt.data !== 'object' || receipt.data === null || Array.isArray(receipt.data)) {
            throw new Error('Expected an actual preview receipt payload.');
        }
        return { ...receipt, data: { ...receipt.data, range } };
    });
    agentRunStore.update((state) => {
        if (state === null) {
            throw new Error('Missing admitted run store.');
        }
        return {
            ...state,
            runs: state.runs.map((entry) => {
                if (entry.runId !== run.runId) {
                    return entry;
                }
                return { ...entry, plan: { ...plan, applicationToolReceipts: receipts } };
            }),
        };
    });
    const updated = {
        ...goals,
        proofs: goals.proofs.map((proof) => {
            const receipt = receipts.find((entry) => entry.callId === proof.preview.provenance?.callId);
            if (receipt === undefined) {
                throw new Error('Missing canonical receipt for the admitted proof.');
            }
            return { ...proof, preview: { ...proof.preview, range }, receiptDigest: digest(receipt) };
        }),
    };
    pendingActionConfirmationStore.update((state) => {
        if (state === null) {
            throw new Error('Missing admitted confirmation store.');
        }
        return {
            ...state,
            confirmations: state.confirmations.map((entry) => {
                if (entry.id !== confirmation.id) {
                    return entry;
                }
                return {
                    ...entry,
                    approvalSnapshot: { ...entry.approvalSnapshot, metricGoalState: JSON.stringify(updated) },
                };
            }),
        };
    });
}

describe('what a measured comparison can still play', () => {
    beforeEach(() => {
        vi.stubGlobal('AudioBuffer', MockAudioBuffer);
    });
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it('renders admitted context, fallback and stale approval', async () => {
        markerStore.set({
            markers: [],
            sections: [{ id: 'chorus', name: 'Chorus', startBeat: 4, endBeat: 8, color: '#ffffff' }],
        });
        flushAutomergeStorageWrites();
        const input = await proposeAuditionedDrums(-6, { sectionId: 'chorus' });
        const measuredRange = { startBeat: 4, endBeat: 8, sectionId: 'chorus', sectionName: 'Chorus' };
        expect(getMeasuredPreviewAuditionView(input).targets[0]).toMatchObject({
            available: true,
            measuredRange,
            excerptSeconds: null,
        });

        const approval = getAgentApprovalView({ confirmationId: input.confirmationId });
        if (approval === null) {
            throw new Error('Missing genuine admitted approval.');
        }
        const selectedIntentGroupIds = approval.intentGroups.map((group) => group.id);
        expect(selectedIntentGroupIds.length).toBeGreaterThan(0);
        const props = { confirmationId: input.confirmationId, selectedIntentGroupIds, surface: 'chat' as const };
        render(createElement(MeasuredPreviewAudition, props));
        const complete = 'Plays the complete Chorus (beats 4–8)';
        expect(screen.getByText(complete)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Baseline' })).toBeEnabled();
        expect(screen.getByRole('button', { name: 'Proposal' })).toBeEnabled();

        await act(async () => {
            keepAsExcerpt(input, 1);
        });

        expect(getMeasuredPreviewAuditionView(input).targets[0]).toMatchObject({
            available: true,
            measuredRange,
            excerptSeconds: 1,
        });
        const excerpt = 'Plays an excerpt of Chorus (beats 4–8). The baseline excerpt lasts about 1 second.';
        expect(screen.queryByText(complete)).toBeNull();
        expect(screen.getByText(excerpt)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Proposal' })).toBeEnabled();

        await act(async () => {
            rewriteAuditionRange(input, { startBeat: 4, endBeat: 8, sectionId: 'conflicting-section' }, false);
        });

        const fallback = 'Plays the loudest 1 seconds of the measured part';
        expect(screen.queryByText(excerpt)).toBeNull();
        expect(screen.getByText(fallback)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Baseline' })).toBeEnabled();
        expect(screen.getByRole('button', { name: 'Proposal' })).toBeEnabled();

        await act(async () => {
            rewriteAuditionRange(input, { startBeat: 4, endBeat: 8, sectionId: 'chorus' }, false);
        });
        expect(screen.getByText(excerpt)).toBeInTheDocument();

        await act(async () => {
            moveTrackFader('bass', 0.5);
        });

        expect(screen.queryByText(complete)).toBeNull();
        expect(screen.queryByText(excerpt)).toBeNull();
        expect(screen.queryByText(fallback)).toBeNull();
        expect(screen.getByText('Measure the exact current proposal before auditioning it.')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Baseline' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Proposal' })).toBeDisabled();
    });

    it('projects exact unnamed beats without inventing a section', async () => {
        const input = await proposeAuditionedDrums();
        expect(getMeasuredPreviewAuditionView(input).targets[0]).toMatchObject({
            available: true,
            measuredRange: { ...RANGE, sectionId: null, sectionName: null },
        });
    });

    it.each([
        { startBeat: 1, endBeat: 8, sectionId: null },
        { startBeat: 0, endBeat: 7, sectionId: null },
        { startBeat: 0, endBeat: 8, sectionId: 'ghost' },
    ])('keeps playback but suppresses context when the proof disagrees with its receipt: %j', async (range) => {
        const input = await proposeAuditionedDrums();
        const original = keptPair(input);
        rewriteAuditionRange(input, range, false);
        expect(keptPair(input).identity).toBe(original.identity);
        expect(getMeasuredPreviewAuditionView(input).targets[0]).toMatchObject({
            available: true,
            measuredRange: null,
        });
    });

    it.each([
        { startBeat: 0, endBeat: 8, sectionId: 'ghost' },
        { startBeat: 1, endBeat: 8, sectionId: 'chorus' },
        { startBeat: 0, endBeat: 7, sectionId: 'chorus' },
    ])('does not name absent or moved sections from an otherwise playable stored proof: %j', async (range) => {
        markerStore.set({
            markers: [],
            sections: [{ id: 'chorus', name: 'Chorus', ...RANGE, color: '#ffffff' }],
        });
        flushAutomergeStorageWrites();
        const input = await proposeAuditionedDrums();
        rewriteAuditionRange(input, range, true);
        expect(getMeasuredPreviewAuditionView(input).targets[0]).toMatchObject({
            available: true,
            measuredRange: null,
        });
    });

    it('refuses a malformed persisted audition without throwing', async () => {
        const input = await proposeAuditionedDrums();
        const confirmation = getPendingActionConfirmation(input.confirmationId);
        const goals = metricGoalStateCodec(confirmation?.approvalSnapshot.metricGoalState);
        if (confirmation === null || goals === null) {
            throw new Error('Missing bound proof.');
        }
        const malformed = {
            ...goals,
            proofs: goals.proofs.map((proof) => ({
                ...proof,
                preview: {
                    ...proof.preview,
                    targets: proof.preview.targets.map((target) => ({ ...target, audition: {} })),
                },
            })),
        };
        pendingActionConfirmationStore.update((state) => {
            if (!state) {
                return state;
            }
            return {
                ...state,
                confirmations: state.confirmations.map((entry) => {
                    if (entry.id !== confirmation.id) {
                        return entry;
                    }
                    return {
                        ...entry,
                        approvalSnapshot: { ...entry.approvalSnapshot, metricGoalState: JSON.stringify(malformed) },
                    };
                }),
            };
        });
        expect(resolveMeasuredPreviewAudition(input)).toEqual({
            status: 'unavailable',
            reason: 'Measure the exact current proposal before auditioning it.',
        });
    });

    it('shares the store among as many targets as one planner preview can hold', async () => {
        const retain = vi.spyOn(audioRenderingUseCases, 'retainAgentAuditionPair');

        await proposeAuditionedDrums();

        expect(retain.mock.calls.map(([kept]) => kept.pairsSharing)).toEqual([ANALYSIS_MEASURE_MAX_TARGETS]);
    });

    it('keeps an earlier card playable when a later card keeps an excerpt of the same baseline', async () => {
        const first = await proposeAuditionedDrums();
        const second = await proposeAuditionedDrums(-3);

        keepAsExcerpt(second, 1);

        expect(keptPair(first).excerptSeconds).toBeNull();
        expect(keptPair(second).excerptSeconds).toBe(1);
    });

    it('matches an excerpt on what it holds when the proposal lifts only the chorus', async () => {
        engine.renderTrackSubgraphOffline
            .mockReset()
            .mockResolvedValueOnce(verseThenChorus(0.25, 0.4))
            .mockResolvedValueOnce(verseThenChorus(0.25, 0.6));
        const input = await proposeAuditionedDrums();

        keepAsExcerpt(input, 2);

        const heard = keptPair(input);
        expect(heard.excerptSeconds).toBe(2);
        expect(Math.abs(playedLoudness(heard.baseline) - playedLoudness(heard.preview))).toBeLessThan(0.1);
    });

    it('says there is nothing to compare when the kept part of one side is silent', async () => {
        engine.renderTrackSubgraphOffline
            .mockReset()
            .mockResolvedValueOnce(verseThenChorus(0.25, 0.4))
            .mockResolvedValueOnce(verseThenChorus(0.25, 0));
        const input = await proposeAuditionedDrums();

        keepAsExcerpt(input, 2);

        expect(resolveMeasuredPreviewAudition(input)).toEqual({
            status: 'unavailable',
            reason: 'Nothing to compare here: this part is silent or too quiet, before or after the change.',
        });
    });

    it('explains when an audible whole range is too short to match', async () => {
        engine.renderTrackSubgraphOffline
            .mockReset()
            .mockResolvedValueOnce(sineBuffer(0.5, 48_000, 0.1))
            .mockResolvedValueOnce(sineBuffer(0.25, 48_000, 0.1));
        const input = await proposeAuditionedDrums();

        expect(resolveMeasuredPreviewAudition(input)).toEqual({
            status: 'unavailable',
            reason: 'Nothing to compare here: this part is too short to match its loudness.',
        });
    });

    it('explains when an audible retained excerpt is too short to match', async () => {
        const input = await proposeAuditionedDrums();

        keepAsExcerpt(input, 0.1);

        expect(resolveMeasuredPreviewAudition(input)).toEqual({
            status: 'unavailable',
            reason: 'Nothing to compare here: this part is too short to match its loudness.',
        });
    });

    it('plays a whole pair matched on the measured range’s own figures', async () => {
        const input = await proposeAuditionedDrums();

        const heard = keptPair(input);

        expect(heard.excerptSeconds).toBeNull();
        expect(
            getPendingActionConfirmation(input.confirmationId)?.approvalSnapshot.measuredPreview?.targets[0]?.audition
        ).toMatchObject({
            baselineIntegratedLoudness: { value: heard.baseline.lufs },
            previewIntegratedLoudness: { value: heard.preview.lufs },
        });
    });

    it('plays an excerpt and states how much it holds', async () => {
        const input = await proposeAuditionedDrums();

        keepAsExcerpt(input, 1);

        expect(keptPair(input).excerptSeconds).toBe(1);
        expect(getMeasuredPreviewAuditionView({ confirmationId: input.confirmationId }).targets[0]).toMatchObject({
            available: true,
            excerptSeconds: 1,
        });
    });

    it('refuses an excerpt that runs past the measured render', async () => {
        const input = await proposeAuditionedDrums();
        const whole = keptPair(input);

        cutKeptRender(whole.preview.buffer, 72_000, 48_000);

        expect(resolveMeasuredPreviewAudition(input)).toEqual(NO_AUDIO_KEPT);
    });

    it('plays two whole renders of different lengths', async () => {
        engine.renderTrackSubgraphOffline
            .mockReset()
            .mockResolvedValueOnce(sineBuffer(0.5, 48_000, 2, 2))
            .mockResolvedValueOnce(sineBuffer(0.25, 44_100, 1.5, 1));
        const input = await proposeAuditionedDrums();

        expect(keptPair(input).excerptSeconds).toBeNull();
    });

    it('says a part with no finite loudness on one side has nothing to compare', async () => {
        engine.renderTrackSubgraphOffline
            .mockReset()
            .mockResolvedValueOnce(sineBuffer(0.5))
            .mockResolvedValueOnce(sineBuffer(0));
        const input = await proposeAuditionedDrums();

        expect(resolveMeasuredPreviewAudition(input)).toEqual({
            status: 'unavailable',
            reason: 'Nothing to compare here: this part is silent or too quiet, before or after the change.',
        });
        expect(agentMeasurementArtifactStore.value?.artifacts).toEqual([]);
    });

    it('says the audio is no longer kept once the store has dropped it', async () => {
        const input = await proposeAuditionedDrums();
        keptPair(input);

        clearAgentMeasurementArtifacts();

        expect(resolveMeasuredPreviewAudition(input)).toEqual(NO_AUDIO_KEPT);
    });

    it('keeps a pending card’s pair through a measurement of the project', async () => {
        const input = await proposeAuditionedDrums();
        const kept = agentMeasurementArtifactStore.value?.artifacts;
        engine.renderTrackSubgraphOffline.mockReset().mockResolvedValue(sineBuffer(0.1));

        const read = await measure({
            scope: DRUMS_SCOPE,
            range: RANGE,
            metrics: ['integratedLoudness'],
            subject: 'project',
        });

        expect(read.receipt).toMatchObject({ status: 'success' });
        expect(engine.renderTrackSubgraphOffline).toHaveBeenCalledTimes(1);
        expect(agentMeasurementArtifactStore.value?.artifacts).toEqual(kept);
        keptPair(input);
    });
});

describe('analysis.measure of a proposal preview', () => {
    // Red when the preview subject stops rendering the proposal's own document beside the live one.
    it('measures a preview that lowers the drums against the live project and leaves the project untouched', async () => {
        const revision = captureProjectRevision();

        const read = await measure(previewArgs(proposalOf(lowerGain(DRUMS_GAIN_ID, -6))), revision);

        expect(read.receipt.error).toBeNull();
        expect(read.receipt).toMatchObject({ status: 'success', revision, data: { subject: 'preview' } });
        const [target] = read.measuredPreview?.targets ?? [];
        expect(target).toMatchObject({
            targetId: 'drums',
            baseline: { integratedLoudness: { status: 'measured' } },
            preview: { integratedLoudness: { status: 'measured' } },
            deltas: { integratedLoudness: { status: 'compared' } },
        });
        const delta = target?.deltas.integratedLoudness;
        expect(delta?.status === 'compared' ? delta.delta : Number.NaN).toBeCloseTo(-6, 1);
        expect(read.commands?.map((command) => command.operation)).toEqual(['setDeviceParameter']);
        expect(captureProjectRevision()).toBe(revision);
        expect(drumsLevel()).toBe(0);
        expect(engine.updateDeviceParam).not.toHaveBeenCalled();
    });

    // The take fades over steady room noise, so reading a moved take where it used to be sung would read the noise.
    it.each([
        {
            edit: 'a level cut on the frames that count in the baseline',
            actions: [
                { type: 'setDeviceParameter', payload: { deviceId: DRUMS_GAIN_ID, paramId: 'gain-level', value: -3 } },
            ],
            observed: 41.18,
        },
        {
            edit: 'a level cut beside a new bus on the frames that count in the baseline',
            actions: [
                { type: 'setDeviceParameter', payload: { deviceId: DRUMS_GAIN_ID, paramId: 'gain-level', value: -3 } },
                { type: 'createBus', payload: { name: 'Parallel' } },
            ],
            observed: 41.18,
        },
        // An isolated preview has no undo-owned audio source proof, so the clip it splits is MIDI.
        {
            edit: 'a level cut beside a split MIDI clip on its own frames',
            actions: [
                { type: 'setDeviceParameter', payload: { deviceId: DRUMS_GAIN_ID, paramId: 'gain-level', value: -3 } },
                { type: 'splitClip', payload: { clipId: 'drums-clip', beat: 2 } },
            ],
            observed: 37.44,
            clipType: 'midi',
        },
        {
            edit: 'a level cut beside a humanize change on its own frames',
            actions: [
                { type: 'setDeviceParameter', payload: { deviceId: DRUMS_GAIN_ID, paramId: 'gain-level', value: -3 } },
                { type: 'setDeviceParameter', payload: { deviceId: DRUMS_LEVAIN_ID, paramId: 'humanize', value: 1 } },
            ],
            observed: 37.44,
            withLevain: true,
        },
        {
            edit: 'a level cut beside an automation range on its own frames',
            actions: [
                { type: 'setDeviceParameter', payload: { deviceId: DRUMS_GAIN_ID, paramId: 'gain-level', value: -3 } },
                {
                    type: 'automateParameterRange',
                    payload: {
                        trackId: 'drums',
                        parameterId: 'pan',
                        range: { startBeat: 0, endBeat: 4 },
                        value: 0.5,
                    },
                },
            ],
            observed: 37.44,
        },
        {
            edit: 'a moved clip on its own frames',
            actions: [{ type: 'moveClip', payload: { clipId: 'drums-clip', trackId: 'drums', startBeat: 1 } }],
            observed: 40.62,
        },
    ] satisfies {
        edit: string;
        actions: AppAction[];
        observed: number;
        clipType?: 'audio' | 'midi';
        withLevain?: boolean;
    }[])('reads the dynamic range of $edit', async ({ actions, observed, clipType, withLevain }) => {
        const clip: Track['clips'][number] = {
            id: 'drums-clip',
            trackId: 'drums',
            name: 'Take',
            type: clipType === 'midi' ? 'midi' : 'audio',
            audioBufferId: 'drums-buffer',
            startBeat: 0,
            endBeat: 4,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#ffffff',
            locked: false,
            muted: false,
        };
        trackStore.set({
            ...trackStore.value!,
            tracks: (trackStore.value?.tracks ?? []).map((track) => {
                if (track.id !== 'drums') {
                    return track;
                }
                const devices = [...track.devices];
                if (withLevain) {
                    devices.push(levainDevice());
                }
                return { ...track, clips: [clip], devices };
            }),
        });
        flushAutomergeStorageWrites();
        const sungAtStart = fadingPhraseInNoise(0, -75);
        const sungLater = fadingPhraseInNoise(0.5, -75);
        engine.renderTrackSubgraphOffline.mockImplementation((request: SubgraphRequest) => {
            const drums = request.renderTracks.find((track) => track.id === 'drums');
            const sung = drums?.clips[0]?.startBeat === 0 ? sungAtStart : sungLater;
            const levelDb = drums?.devices[0]?.parameterValues['gain-level'] ?? 0;
            return Promise.resolve(
                metricGoalAudioBuffer(
                    (time) => (sung[Math.round(time * PHRASE_SAMPLE_RATE)] ?? 0) * 10 ** (levelDb / 20),
                    sung.length / PHRASE_SAMPLE_RATE
                )
            );
        });
        const revision = captureProjectRevision();
        const compiled = compileAgentActionExecution({
            actions,
            actionLabels: actions.map((action) => action.type),
            context: getProjectContext(),
            intent: PROMPT,
            projectRevision: revision,
            runId: RUN_ID,
            group: { groupId: 'group-preview', groupLabel: PROMPT },
            requiresConfirmation: true,
        });
        const parsed = parseVersionedCommandBatchEnvelope(
            compiled.commandBatch.serialized,
            compiled.commandBatch.authority
        );
        if (parsed.status === 'invalid') {
            throw new Error(parsed.reason);
        }
        const context = getProjectContext();

        const read = await executeAnalysisMeasure({
            call: {
                name: 'analysis.measure',
                arguments: previewArgs(proposalOf(lowerGain(DRUMS_GAIN_ID, -6)), ['dynamicRangeEstimate']),
            },
            callId: 'measure-1',
            turn: 1,
            projectRevision: revision,
            sections: context.sections ?? [],
            preview: { ...previewDependencies(), preparedBatch: parsed.envelope },
        });

        expect(read.receipt.error).toBeNull();
        expect(read.measuredPreview?.targets[0]).toMatchObject({
            baseline: { dynamicRangeEstimate: { value: expect.closeTo(41.18, 1) } },
            preview: { dynamicRangeEstimate: { value: expect.closeTo(observed, 1) } },
        });
    });

    it('retains the exact differing render pair and private match figures without widening requested metrics', async () => {
        const revision = captureProjectRevision();
        const history = structuredClone(undoHistoryStore.value);
        const baseline = sineBuffer(0.5, 48_000, 2, 2);
        const proposed = sineBuffer(0.25, 44_100, 1.5, 1);
        const baselinePcm = baseline.getChannelData(0).slice();
        const proposedPcm = proposed.getChannelData(0).slice();
        engine.renderTrackSubgraphOffline.mockReset().mockResolvedValueOnce(baseline).mockResolvedValueOnce(proposed);
        scriptMeasureThenAdoptTurns(revision, proposalOf(lowerGain(DRUMS_GAIN_ID, -6)), ['rms']);
        const { planned, confirmationId } = await approvalMeasuredPreview(revision);
        const saved = getPendingActionConfirmation(confirmationId)?.approvalSnapshot.measuredPreview;
        const pair = saved?.targets[0]?.audition;
        if (pair === undefined) {
            throw new Error('The actual admitted preview must carry its retained audition pair.');
        }
        expect(pair).toMatchObject({
            baseline: {
                route: 'isolated-subgraph',
                sampleRate: 48_000,
                frameCount: 96_000,
                channelCount: 2,
                durationSeconds: 2,
            },
            preview: {
                route: 'isolated-subgraph',
                sampleRate: 44_100,
                frameCount: 66_150,
                channelCount: 1,
                durationSeconds: 1.5,
            },
            baselineIntegratedLoudness: { status: 'measured', unit: 'LUFS' },
            previewIntegratedLoudness: { status: 'measured', unit: 'LUFS' },
        });
        const kept = getAgentAuditionPair({
            baselineAddress: pair.baseline.artifact.contentAddress,
            previewAddress: pair.preview.artifact.contentAddress,
        });
        expect(kept?.baseline.buffer).toBe(baseline);
        expect(kept?.preview.buffer).toBe(proposed);
        expect(saved?.provenance).toMatchObject({ origin: 'planner', callId: 'measure-1', runId: expect.any(String) });
        expect(Object.keys(saved?.targets[0]?.baseline ?? {})).toEqual(['rms']);
        expect(Object.keys(saved?.targets[0]?.preview ?? {})).toEqual(['rms']);
        expect(Object.keys(saved?.targets[0]?.deltas ?? {})).toEqual(['rms']);
        const receipt = planned.applicationToolReceipts?.find(({ callId }) => callId === 'measure-1');
        expect(receipt?.data).toMatchObject({
            metrics: ['rms'],
            targets: [
                { baselineRender: { route: 'isolated-subgraph' }, previewRender: { route: 'isolated-subgraph' } },
            ],
        });
        expect(JSON.stringify(receipt)).not.toContain('audition');
        expect(JSON.stringify(receipt)).not.toContain('baselineIntegratedLoudness');
        expect(JSON.stringify(receipt)).not.toContain('AudioBuffer');
        expect(baseline.getChannelData(0)).toEqual(baselinePcm);
        expect(proposed.getChannelData(0)).toEqual(proposedPcm);
        expect(captureProjectRevision()).toBe(revision);
        expect(undoHistoryStore.value).toEqual(history);
        expect(drumsLevel()).toBe(0);
        expect(engine.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('keeps requested measurement success when auxiliary loudness is unavailable', async () => {
        const measureObjective = audioAnalysisUseCases.measureAgentScopeRender;
        const spy = vi.spyOn(audioAnalysisUseCases, 'measureAgentScopeRender').mockImplementation((buffer, metrics) => {
            const figures = measureObjective(buffer, metrics);
            delete figures.integratedLoudness;
            return figures;
        });
        try {
            const read = await measure(previewArgs(proposalOf(lowerGain(DRUMS_GAIN_ID, -6)), ['rms']));
            expect(read.receipt).toMatchObject({ status: 'success', data: { metrics: ['rms'] }, error: null });
            expect(read.measuredPreview?.targets[0]).toMatchObject({
                baseline: { rms: { status: 'measured' } },
                preview: { rms: { status: 'measured' } },
                audition: {
                    baselineIntegratedLoudness: { status: 'unavailable' },
                    previewIntegratedLoudness: { status: 'unavailable' },
                },
            });
        } finally {
            spy.mockRestore();
        }
    });

    // Red when the loop stops comparing a retained preview's revision with the measurement's own.
    it('refuses a proposal adopting a preview measured at another revision', async () => {
        const result = await measureThenAdopt(proposalOf(lowerGain(DRUMS_GAIN_ID, -6)), 'revision-moved-on');

        expect(result.status).toBe('rejected');
        if (result.status === 'rejected') {
            expect(result.reason).toContain('stale transform compilation or recipe expansion, or measured preview');
        }
    });

    // Red when a proposal list that fails grounding is still previewed, measured or retained.
    it('returns a typed failure for a proposal list that fails grounding and retains nothing', async () => {
        // Below the gain device's −60 dB floor: the list compiles, and the bridge refuses the value.
        const result = await measureThenAdopt(proposalOf(lowerGain(DRUMS_GAIN_ID, -80)), captureProjectRevision());

        expect(result.status).toBe('rejected');
        if (result.status === 'rejected') {
            expect(result.reason).toContain('unknown, duplicate, or failed');
            expect(result.receipts[0]).toMatchObject({
                status: 'failure',
                error: {
                    code: 'preview-proposal-rejected',
                    safeMessage: expect.stringContaining('The proposal list failed grounding'),
                },
            });
        }
        expect(engine.renderTrackSubgraphOffline).not.toHaveBeenCalled();
    });

    // Red when the default subject stops returning the project receipt it always has.
    // Red when compiling or previewing a track the batch creates draws from the session palette.
    it('leaves the session palette where it was after measuring a preview that creates a track', async () => {
        commandTrackDefaultsPort.setTrackColorProvider(reserveNextTrackColorForCommand);
        // Learn the palette's order from the real palette: each color's successor.
        const draws = Array.from({ length: 30 }, () => reserveNextTrackColorForCommand());
        const successor = new Map(draws.slice(1).map((color, index) => [draws[index], color]));
        const before = reserveNextTrackColorForCommand();
        const addRoom = { id: 'add-room', name: 'addTrack', arguments: { name: 'Drum Room', kind: 'audio' } };

        const read = await measure(previewArgs({ schemaVersion: 1, items: [addRoom] }));

        expect(read.receipt.error).toBeNull();
        expect(reserveNextTrackColorForCommand()).toBe(successor.get(before));
    });

    it('measures the project unchanged when no subject is named', async () => {
        const revision = captureProjectRevision();

        const read = await measure({ scope: DRUMS_SCOPE, range: RANGE, metrics: ['integratedLoudness'] }, revision);

        expect(read).toMatchObject({ commands: null, measuredPreview: null });
        expect(read.receipt).toMatchObject({ status: 'success', revision });
        expect(read.receipt.data).not.toHaveProperty('subject');
        expect(read.receipt.data).toMatchObject({
            kind: 'analysis-measurement',
            targets: [{ targetId: 'drums', measurements: { integratedLoudness: { status: 'measured' } } }],
        });
        expect(engine.renderTrackSubgraphOffline).toHaveBeenCalledOnce();
    });
});

describe('a measured preview through proposal and approval', () => {
    // Red when an adopted preview stops carrying its measured commands into the batch, or its
    // figures stop reaching the approval view.
    it('adopts the preview by call id as exactly the measured batch and shows its deltas for approval', async () => {
        const revision = captureProjectRevision();
        scriptMeasureThenAdoptTurns(revision, proposalOf(lowerGain(DRUMS_GAIN_ID, -6)));

        const planned = await parsePromptToActions({
            prompt: PROMPT,
            context: getProjectContext(),
            projectRevision: revision,
        });

        expect(planned.rejectionReason).toBeUndefined();
        const measured = planned.applicationToolReceipts?.find((receipt) => receipt.callId === 'measure-1');
        expect(measured?.status).toBe('success');
        const data: unknown = measured?.data;
        const measuredCommands = typeof data === 'object' && data !== null && 'commands' in data ? data.commands : null;
        expect(planned.actions).toHaveLength(1);
        expect(planned.actions).toMatchObject([
            { type: 'setDeviceParameter', payload: { deviceId: DRUMS_GAIN_ID, paramId: 'gain-level', value: -6 } },
        ]);
        expect(measuredCommands).toEqual([
            { name: 'setDeviceParameter', arguments: { deviceId: DRUMS_GAIN_ID, paramId: 'gain-level', value: -6 } },
        ]);

        const confirmationId = persistForApproval(planned, revision);
        const [target] = getAgentApprovalView({ confirmationId })?.measuredPreview?.targets ?? [];
        const loudness = target?.metrics.find((metric) => metric.metricId === 'integratedLoudness');
        expect(target?.targetId).toBe('drums');
        expect(loudness?.baseline).toMatchObject({ unit: 'LUFS' });
        expect(loudness?.preview).toMatchObject({ unit: 'LUFS' });
        expect(loudness?.delta?.value).toBeCloseTo(-6, 1);
        expect(drumsLevel()).toBe(0);
    });

    // Red when the order the planning prompt states (resolve, measure, discover and expand a recipe, measure
    // the planned list as a preview, then propose adopting only the preview by call id) stops completing
    // with measured deltas.
    it('completes the prompt-stated method: resolve, measure, recipe, preview measure, then a propose adopting the preview', async () => {
        const revision = captureProjectRevision();
        const historyBefore = structuredClone(undoHistoryStore.value);
        const recipeValues = [
            { paramId: 'comp-threshold', value: -18 },
            { paramId: 'comp-ratio', value: 4 },
            { paramId: 'comp-attack', value: 30 },
            { paramId: 'comp-release', value: 100 },
            { paramId: 'comp-makeup', value: 4.5 },
        ];
        const ADOPTED_CALL_IDS = ['measure-preview'];
        scriptTurns(revision, [
            // The target is resolved from the project context, so no project.query turn is spent. The
            // measure and the discovery need no earlier receipt and share a turn: four tool turns, after
            // the interpretation turn above.
            [
                {
                    id: 'measure-target',
                    name: 'analysis.measure',
                    arguments: {
                        scope: DRUMS_SCOPE,
                        range: RANGE,
                        metrics: ['integratedLoudness'],
                        subject: 'project',
                    },
                },
                {
                    id: 'discover-1',
                    name: 'recipe.discover',
                    arguments: { descriptors: ['punchy'], targetId: 'drums' },
                },
            ],
            [
                {
                    id: 'expand-1',
                    name: 'recipe.expand',
                    arguments: {
                        recipeId: 'drums-punchy',
                        targetId: 'drums',
                        values: recipeValues.map((value) => ({ step: 0, ...value })),
                    },
                },
            ],
            [
                {
                    id: 'measure-preview',
                    name: 'analysis.measure',
                    arguments: {
                        scope: DRUMS_SCOPE,
                        range: RANGE,
                        metrics: ['integratedLoudness'],
                        subject: 'preview',
                        recipeCallId: 'expand-1',
                    },
                },
            ],
            [proposeCall({ commands: [], compiledCallIds: ADOPTED_CALL_IDS })],
        ]);

        const planned = await parsePromptToActions({
            prompt: PROMPT,
            context: getProjectContext(),
            projectRevision: revision,
        });

        const receipts = planned.applicationToolReceipts ?? [];
        const failedReads = receipts.flatMap((receipt) => (receipt.error === null ? [] : [receipt.error.safeMessage]));
        expect({ rejection: planned.rejectionReason ?? null, failedReads }).toEqual({
            rejection: null,
            failedReads: [],
        });
        expect(vi.mocked(generateToolPlanningOutcome)).toHaveBeenCalledTimes(4);
        expect(vi.mocked(generateToolPlanningOutcome).mock.calls[0]?.[8]).toEqual({ mode: 'auto' });
        expect(vi.mocked(generateToolPlanningOutcome).mock.calls[2]?.[8]).toEqual({ mode: 'auto' });
        const replay: HostedTurnHistory | undefined = vi
            .mocked(generateToolPlanningOutcome)
            .mock.calls.at(-1)?.[9]?.history;
        expect(replay?.flatMap((turn) => turn.receipts).map((receipt) => receipt.callId)).toEqual(
            receipts.map((receipt) => receipt.callId)
        );
        const turnOf = (callId: string) => receipts.find((receipt) => receipt.callId === callId)?.turn;
        expect(turnOf('discover-1')).toBe(turnOf('measure-target'));
        expect(turnOf('expand-1')).toBeGreaterThan(turnOf('discover-1') ?? Number.POSITIVE_INFINITY);
        expect(turnOf('measure-preview')).toBeGreaterThan(turnOf('expand-1') ?? Number.POSITIVE_INFINITY);
        expect(receipts.map(({ callId, status }) => ({ callId, status }))).toEqual(
            expect.arrayContaining(
                ['measure-target', 'discover-1', 'expand-1', 'measure-preview'].map((callId) => ({
                    callId,
                    status: 'success',
                }))
            )
        );
        const expansion: unknown = receipts.find(({ callId }) => callId === 'expand-1')?.data;
        const expandedValues =
            typeof expansion === 'object' && expansion !== null && 'values' in expansion ? expansion.values : null;
        // The recipe's compressor step also states Auto Makeup on, a single-value window the call leaves
        // to the recipe, so the expansion reports it first, at its window's middle.
        expect(expandedValues).toMatchObject([{ paramId: 'comp-auto-makeup', value: 1 }, ...recipeValues]);
        // A placed Compressor already holds ratio 4 and release 100, so only the other four are written:
        // the switch on, against a placed Compressor's off, among them.
        expect(planned.actions).toMatchObject([
            { type: 'addDevice', payload: { trackId: 'drums', deviceType: 'builtin-compressor' } },
            { type: 'setDeviceParameter', payload: { paramId: 'comp-auto-makeup', value: 1 } },
            { type: 'setDeviceParameter', payload: { paramId: 'comp-threshold', value: -18 } },
            { type: 'setDeviceParameter', payload: { paramId: 'comp-attack', value: 30 } },
            { type: 'setDeviceParameter', payload: { paramId: 'comp-makeup', value: 4.5 } },
        ]);

        const confirmationId = persistForApproval(planned, revision);
        const view = getAgentApprovalView({ confirmationId });
        expect(view?.recipes).toMatchObject([
            { recipeId: 'drums-punchy', targetId: 'drums', title: expect.any(String) },
        ]);
        expect(view?.recipes).toHaveLength(1);
        expect(planned.adoptedRecipes ?? []).toEqual([]);
        expect(planned.actions).toHaveLength(5);
        const [target] = view?.measuredPreview?.targets ?? [];
        const loudness = target?.metrics.find((metric) => metric.metricId === 'integratedLoudness');
        expect(target?.targetId).toBe('drums');
        expect(typeof loudness?.delta?.value).toBe('number');
        expect(captureProjectRevision()).toBe(revision);
        expect(undoHistoryStore.value).toEqual(historyBefore);
        expect(engine.updateDeviceParam).not.toHaveBeenCalled();
    });

    // Red when the query branch the planning prompt states (the context cannot resolve the target: the
    // interpretation, project.query plus baseline, discovery, expansion, then a propose adopting the expansion)
    // stops fitting the loop's turns or completing without a rejection.
    it('completes the prompt-stated query branch in the loop turns: query and baseline, discover, expand, then adopt the expansion', async () => {
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            projectId: '405e744b-dead-843a-9395-86fdcd66368c',
        });
        // The identity is persisted through the CRDT, so the revision is captured only once that write has landed.
        flushAutomergeStorageWrites();
        const revision = captureProjectRevision();
        scriptTurns(revision, [
            [
                { id: 'resolve-target', name: 'project.query', arguments: { type: 'project-summary' } },
                { id: 'query-baseline', name: 'analysis.measure', arguments: { scope: DRUMS_SCOPE, range: RANGE } },
            ],
            [
                {
                    id: 'discover-1',
                    name: 'recipe.discover',
                    arguments: { descriptors: ['punchy'], targetId: 'drums' },
                },
            ],
            [{ id: 'expand-1', name: 'recipe.expand', arguments: { recipeId: 'drums-punchy', targetId: 'drums' } }],
            [proposeCall({ commands: [], compiledCallIds: ['expand-1'] })],
        ]);

        const planned = await parsePromptToActions({
            prompt: PROMPT,
            context: getProjectContext(),
            projectRevision: revision,
        });

        const receipts = planned.applicationToolReceipts ?? [];
        const failedReads = receipts.flatMap((receipt) => (receipt.error === null ? [] : [receipt.error.safeMessage]));
        expect({ rejection: planned.rejectionReason ?? null, failedReads }).toEqual({
            rejection: null,
            failedReads: [],
        });
        expect(vi.mocked(generateToolPlanningOutcome)).toHaveBeenCalledTimes(4);
        expect(receipts.map(({ callId, status }) => ({ callId, status }))).toEqual(
            expect.arrayContaining(
                ['resolve-target', 'discover-1', 'expand-1'].map((callId) => ({ callId, status: 'success' }))
            )
        );
        // A placed Compressor already holds ratio 4, so only the other five are written: the recipe's
        // Auto Makeup on, against a placed Compressor's off, among them.
        expect(planned.actions).toMatchObject([
            { type: 'addDevice', payload: { trackId: 'drums', deviceType: 'builtin-compressor' } },
            { type: 'setDeviceParameter', payload: { paramId: 'comp-auto-makeup', value: 1 } },
            { type: 'setDeviceParameter', payload: { paramId: 'comp-threshold', value: -16 } },
            { type: 'setDeviceParameter', payload: { paramId: 'comp-attack', value: 25 } },
            { type: 'setDeviceParameter', payload: { paramId: 'comp-release', value: 90 } },
            { type: 'setDeviceParameter', payload: { paramId: 'comp-makeup', value: 4.5 } },
        ]);
        expect(planned.actions).toHaveLength(6);
        expect(planned.measuredPreview).toBeUndefined();
    });

    // Red when the batch hash counts the ids each compilation mints for the objects it creates.
    it('shows the figures for a preview that creates a device, though the adopting batch mints new ids', async () => {
        const revision = captureProjectRevision();
        const addGain = {
            id: 'add-gain',
            name: 'addDevice',
            arguments: { deviceType: 'builtin-gain', binding: 'gain' },
            selector: {
                targetArgument: 'trackId',
                entity: 'track',
                where: { name: 'Drums' },
                quantity: { unit: 'targets', exactly: 1 },
            },
        };
        const setGain = {
            id: 'set-gain',
            name: 'setDeviceParameter',
            arguments: { deviceId: '$gain', paramId: 'gain-level', value: -6 },
            dependsOn: ['add-gain'],
        };
        scriptMeasureThenAdoptTurns(revision, { schemaVersion: 1, items: [addGain, setGain] });

        const { planned, measuredPreview } = await approvalMeasuredPreview(revision);

        expect(planned.actions).toMatchObject([
            { type: 'addDevice', payload: { trackId: 'drums' } },
            { type: 'setDeviceParameter', payload: { paramId: 'gain-level', value: -6 } },
        ]);
        expect(measuredPreview?.targets.map(({ targetId }) => targetId)).toEqual(['drums']);
    });

    // Red when the batch hash counts the ids the application assigns an object nothing binds.
    it('shows the figures for a preview that creates an unbound track, whose ids each compilation assigns', async () => {
        const revision = captureProjectRevision();
        const addRoom = { id: 'add-room', name: 'addTrack', arguments: { name: 'Drum Room', kind: 'audio' } };
        scriptMeasureThenAdoptTurns(revision, { schemaVersion: 1, items: [addRoom] });

        const { planned, measuredPreview } = await approvalMeasuredPreview(revision);

        expect(planned.actions).toMatchObject([{ type: 'addTrack', payload: { name: 'Drum Room' } }]);
        expect(measuredPreview?.targets.map(({ targetId }) => targetId)).toEqual(['drums']);
    });

    // Each row below is red when the figures are attached without comparing the persisted batch's
    // content hash with the hash of the batch the preview rendered.
    it('shows no figures when the turn adds a workflow call beside the adopted preview', async () => {
        const revision = captureProjectRevision();
        scriptTurns(revision, [
            [measureCallFor('measure-1', proposalOf(lowerGain(DRUMS_GAIN_ID, -6)))],
            [
                proposeCall({ commands: [], compiledCallIds: ['measure-1'] }),
                { id: 'trim-1', name: 'setDeviceParameter', arguments: TRIM_EDIT },
            ],
        ]);

        const { planned, measuredPreview } = await approvalMeasuredPreview(revision);

        expect(planned.actions).toHaveLength(2);
        expect(measuredPreview).toBeNull();
    });

    it('shows no figures when the proposal adopts a second compilation beside the preview', async () => {
        const revision = captureProjectRevision();
        scriptTurns(revision, [
            [measureCallFor('measure-1', proposalOf(lowerGain(DRUMS_GAIN_ID, -6)))],
            [measureCallFor('measure-2', proposalOf(lowerGain(DRUMS_TRIM_ID, -12)))],
            [proposeCall({ commands: [], compiledCallIds: ['measure-1', 'measure-2'] })],
        ]);

        const { planned, measuredPreview } = await approvalMeasuredPreview(revision);

        expect(planned.actions).toHaveLength(2);
        expect(measuredPreview).toBeNull();
    });

    it('shows no figures when the proposal carries a command of its own beside the preview', async () => {
        const revision = captureProjectRevision();
        scriptTurns(revision, [
            [
                measureCallFor('measure-1', proposalOf(lowerGain(DRUMS_GAIN_ID, -6))),
                {
                    id: 'discover-1',
                    name: 'agent.catalog.discover',
                    arguments: { category: 'command', names: ['setDeviceParameter'] },
                },
            ],
            [
                proposeCall({
                    commands: [{ name: 'setDeviceParameter', arguments: TRIM_EDIT }],
                    compiledCallIds: ['measure-1'],
                }),
            ],
        ]);

        const { planned, measuredPreview } = await approvalMeasuredPreview(revision);

        expect(planned.actions).toHaveLength(2);
        expect(measuredPreview).toBeNull();
    });

    // Red when the persisted figures stop matching the batch they were measured on, so a
    // re-proposal that rebuilds the very same batch loses them.
    it('keeps the measured preview on a re-proposal of the identical batch', async () => {
        const revision = captureProjectRevision();
        scriptMeasureThenAdoptTurns(revision, proposalOf(lowerGain(DRUMS_GAIN_ID, -6), lowerGain(DRUMS_TRIM_ID, -3)));
        const { confirmationId, measuredPreview } = await approvalMeasuredPreview(revision);
        expect(measuredPreview).not.toBeNull();

        const reproposed = await reproposePendingChatActions({ confirmationId });

        expect(reproposed.status).toBe('reproposed');
        if (reproposed.status === 'reproposed') {
            expect(reproposed.confirmationId).not.toBe(confirmationId);
            expect(commandIdsOf(reproposed.confirmationId)).toHaveLength(2);
            const [target] =
                getAgentApprovalView({ confirmationId: reproposed.confirmationId })?.measuredPreview?.targets ?? [];
            const loudness = target?.metrics.find((metric) => metric.metricId === 'integratedLoudness');
            expect(loudness?.delta?.value).toBeCloseTo(-9, 1);
        }
    });

    // Red when a re-proposal anchored to a later revision keeps figures rendered from the older mix.
    it('drops the measured preview when a re-proposal rebinds the identical batch to a project that moved', async () => {
        const revision = captureProjectRevision();
        scriptMeasureThenAdoptTurns(revision, proposalOf(lowerGain(DRUMS_GAIN_ID, -6)));
        const { confirmationId, measuredPreview } = await approvalMeasuredPreview(revision);
        expect(measuredPreview).not.toBeNull();
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === 'bass' ? { ...track, gain: 0.5 } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        expect(captureProjectRevision()).not.toBe(revision);

        const reproposed = await reproposePendingChatActions({ confirmationId });

        expect(reproposed.status).toBe('reproposed');
        if (reproposed.status === 'reproposed') {
            expect(commandIdsOf(reproposed.confirmationId)).toHaveLength(1);
            expect(
                getPendingActionConfirmation(reproposed.confirmationId)?.approvalSnapshot.measuredPreview
            ).toBeUndefined();
        }
    });

    // Red when a re-proposal keeps figures for a batch it has cut down.
    it('drops the measured preview from a subset re-proposal', async () => {
        const revision = captureProjectRevision();
        scriptMeasureThenAdoptTurns(revision, proposalOf(lowerGain(DRUMS_GAIN_ID, -6), lowerGain(DRUMS_TRIM_ID, -3)));
        const planned = await parsePromptToActions({
            prompt: PROMPT,
            context: getProjectContext(),
            projectRevision: revision,
        });
        expect(planned.rejectionReason).toBeUndefined();
        const confirmationId = persistForApproval(planned, revision);
        expect(getPendingActionConfirmation(confirmationId)?.approvalSnapshot.measuredPreview).toBeDefined();
        const [drumsCommandId] = commandIdsOf(confirmationId);

        const reproposed = await reproposePendingChatActions({
            confirmationId,
            selectedIntentGroupIds: drumsCommandId === undefined ? [] : [drumsCommandId],
        });

        expect(reproposed.status).toBe('reproposed');
        if (reproposed.status === 'reproposed') {
            expect(commandIdsOf(reproposed.confirmationId)).toHaveLength(1);
            expect(
                getPendingActionConfirmation(reproposed.confirmationId)?.approvalSnapshot.measuredPreview
            ).toBeUndefined();
            expect(getAgentApprovalView({ confirmationId: reproposed.confirmationId })?.measuredPreview).toBeNull();
        }
    });
});

describe('recipe preview evidence stays with the exact measured batch', () => {
    it('keeps both recipe identity and figures on unchanged whole reproposal', async () => {
        const revision = captureProjectRevision();
        scriptRecipePreview(revision);
        const { confirmationId } = await approvalMeasuredPreview(revision);
        const original = getAgentApprovalView({ confirmationId });
        expect(original?.recipes).toHaveLength(1);
        expect(original?.measuredPreview).not.toBeNull();
        const result = await reproposePendingChatActions({ confirmationId });
        expect(result.status).toBe('reproposed');
        if (result.status !== 'reproposed') {
            throw new Error('Expected reproposal');
        }
        const view = getAgentApprovalView({ confirmationId: result.confirmationId });
        expect(view?.recipes).toEqual(original?.recipes);
        expect(view?.measuredPreview).toEqual(original?.measuredPreview);
        expect(getPendingActionConfirmation(result.confirmationId)?.approvalSnapshot.adoptedRecipes ?? []).toEqual([]);
    });

    // Red when a confirm-time rebind drops the single recipe the unchanged batch content measured.
    it('keeps the single recipe through a confirm-time rebind while its old figures stop binding', async () => {
        const revision = captureProjectRevision();
        scriptRecipePreview(revision);
        const { confirmationId } = await approvalMeasuredPreview(revision);
        const oldPreview = getPendingActionConfirmation(confirmationId)?.approvalSnapshot.measuredPreview;
        expect(oldPreview?.recipeSource).toBeDefined();
        expect(getAgentApprovalView({ confirmationId })?.recipes).toHaveLength(1);

        await executeAppAction({ type: 'renameTrack', payload: { trackId: 'bass', name: 'Bass Lead' } });
        flushAutomergeStorageWrites();
        expect(captureProjectRevision()).not.toBe(revision);

        await expect(confirmPendingChatActions({ confirmationId })).resolves.toMatchObject({
            status: 'reapproval_required',
        });

        const view = getAgentApprovalView({ confirmationId });
        expect(view?.recipes).toMatchObject([oldPreview?.recipeSource]);
        expect(view?.measuredPreview).toBeNull();
        expect(view?.metricGoals.status).not.toBe('verified');
        const rebound = getPendingActionConfirmation(confirmationId)?.approvalSnapshot.commandBatch;
        if (rebound === undefined) {
            throw new Error('Expected the rebound card to carry its command batch.');
        }
        const parsed = parseVersionedCommandBatchEnvelope(rebound.serialized, rebound.authority);
        if (parsed.status !== 'valid') {
            throw new Error('Expected the rebound command batch to parse.');
        }
        expect(bindMeasuredPreviewToBatch(oldPreview, parsed.envelope)).toBeUndefined();
    });

    it('grants no single recipe provenance without a readable command batch', async () => {
        const revision = captureProjectRevision();
        scriptRecipePreview(revision);
        const { confirmationId } = await approvalMeasuredPreview(revision);
        const confirmation = getPendingActionConfirmation(confirmationId);
        if (confirmation === null) {
            throw new Error('Expected the confirmation to be retained.');
        }
        expect(readConfirmationAdoptedRecipes(confirmation)).toHaveLength(1);
        const { commandBatch, ...snapshot } = confirmation.approvalSnapshot;
        expect(readConfirmationAdoptedRecipes({ ...confirmation, approvalSnapshot: snapshot })).toEqual([]);
        if (commandBatch === undefined) {
            throw new Error('Expected the confirmation to carry a command batch.');
        }
        const unreadable = {
            ...confirmation,
            approvalSnapshot: {
                ...confirmation.approvalSnapshot,
                commandBatch: { ...commandBatch, serialized: 'not a command batch' },
            },
        };
        expect(readConfirmationAdoptedRecipes(unreadable)).toEqual([]);
    });

    it('drops both recipe identity and figures from an augmented terminal batch', async () => {
        const revision = captureProjectRevision();
        scriptRecipePreview(revision, [{ name: 'setDeviceParameter', arguments: TRIM_EDIT }]);
        const { confirmationId } = await approvalMeasuredPreview(revision);
        expect(getAgentApprovalView({ confirmationId })).toMatchObject({ recipes: [], measuredPreview: null });
    });

    it('drops identity and figures when one measured value changes before persistence', async () => {
        const revision = captureProjectRevision();
        scriptRecipePreview(revision);
        const planned = await parsePromptToActions({
            prompt: PROMPT,
            context: getProjectContext(),
            projectRevision: revision,
        });
        expect(planned.rejectionReason).toBeUndefined();
        expect(planned.measuredPreview?.recipeSource).toBeDefined();
        const actions = planned.actions.map((action) => {
            if (action.type === 'setDeviceParameter' && action.payload.paramId === 'comp-threshold') {
                return { ...action, payload: { ...action.payload, value: -20 } };
            }
            return action;
        });
        const confirmationId = persistForApproval({ ...planned, actions }, revision);
        expect(getAgentApprovalView({ confirmationId })).toMatchObject({ recipes: [], measuredPreview: null });
    });

    it.each(['budget', 'duplicate-reference'] as const)(
        'refuses adoption after %s without granting preview provenance',
        async (mode) => {
            const revision = captureProjectRevision();
            const preview = previewDependencies();
            const expansion = executeRecipeExpansion({
                call: recipeExpansionCall(),
                callId: 'expand-1',
                turn: 1,
                ordinal: 1,
                context: preview.context,
                revision,
            });
            const expansionBytes = new TextEncoder().encode(JSON.stringify(expansion.receipt)).length;
            const ids = mode === 'duplicate-reference' ? ['measure-recipe', 'measure-recipe'] : ['measure-recipe'];
            const turns = [
                [recipeExpansionCall()],
                [recipePreviewCall()],
                [proposeCall({ commands: [], compiledCallIds: ids })],
            ];
            const requestTurn = vi.fn();
            for (const toolCalls of turns) {
                requestTurn.mockResolvedValueOnce({ status: 'complete', toolCalls });
            }
            const measured: AnalysisMeasureRead[] = [];
            const loopInput: Parameters<typeof runApplicationOwnedToolLoop>[0] = {
                loopId: 'recipe-preview-admission',
                terminalToolNames: new Set(['command.batch.propose']),
                requestTurn,
                recipe: {
                    toolName: 'recipe.expand',
                    revision,
                    execute: (call, ids) =>
                        executeRecipeExpansion({ call, ...ids, context: preview.context, revision }),
                },
                measurement: {
                    toolName: 'analysis.measure',
                    revision,
                    execute: async (call, ids) => {
                        const read = await executeAnalysisMeasure({
                            call,
                            ...ids,
                            projectRevision: revision,
                            sections: [],
                            preview: { ...preview, retainedCompilations: ids.retainedCompilations },
                        });
                        measured.push(read);
                        return read;
                    },
                },
            };
            if (mode === 'budget') {
                loopInput.limits = { maxReceiptBytesPerCall: expansionBytes };
            }
            const result = await runApplicationOwnedToolLoop(loopInput);
            expect(measured[0]?.receipt.status).toBe('success');
            expect(measured[0]?.measuredPreview?.recipeSource).toBeDefined();
            expect(result).toMatchObject({
                status: 'rejected',
                reason: expect.stringContaining('unknown, duplicate, or failed'),
            });
            if (mode === 'budget') {
                expect(new TextEncoder().encode(JSON.stringify(measured[0]?.receipt)).length).toBeGreaterThan(
                    expansionBytes
                );
                expect(result.receipts.find((receipt) => receipt.callId === 'expand-1')?.status).toBe('success');
                expect(result.receipts.find((receipt) => receipt.callId === 'measure-recipe')?.status).toBe('failure');
            }
        }
    );

    it('drops both recipe identity and figures when the revision moves', async () => {
        const revision = captureProjectRevision();
        scriptRecipePreview(revision);
        const { confirmationId } = await approvalMeasuredPreview(revision);
        trackStore.set({
            ...trackStore.value!,
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === 'bass' ? { ...track, gain: 0.5 } : track
            ),
        });
        flushAutomergeStorageWrites();
        const result = await reproposePendingChatActions({ confirmationId });
        expect(result.status).toBe('reproposed');
        if (result.status !== 'reproposed') {
            throw new Error('Expected reproposal');
        }
        expect(getAgentApprovalView({ confirmationId: result.confirmationId })).toMatchObject({
            recipes: [],
            measuredPreview: null,
        });
    });

    it('drops identity and figures for a subset even if its digest equals the whole batch', async () => {
        vi.spyOn(batchDigest, 'digestCommandBatchContent').mockReturnValue('same-content-digest');
        const revision = captureProjectRevision();
        scriptRecipePreview(revision);
        const { confirmationId } = await approvalMeasuredPreview(revision);
        expect(getAgentApprovalView({ confirmationId })?.recipes).toHaveLength(1);
        const [deviceCommandId] = commandIdsOf(confirmationId);
        if (deviceCommandId === undefined) {
            throw new Error('Expected device command');
        }
        const result = await reproposePendingChatActions({ confirmationId, selectedIntentGroupIds: [deviceCommandId] });
        expect(result.status).toBe('reproposed');
        if (result.status !== 'reproposed') {
            throw new Error('Expected subset reproposal');
        }
        expect(getAgentApprovalView({ confirmationId: result.confirmationId })).toMatchObject({
            recipes: [],
            measuredPreview: null,
        });
    });

    it('remeasures an admitted earlier recipe in a later turn without expanding it again', async () => {
        const revision = captureProjectRevision();
        const preview = previewDependencies();
        const turns = [
            [recipeExpansionCall()],
            [recipePreviewCall('measure-first')],
            [recipePreviewCall('measure-second')],
            [proposeCall({ commands: [], compiledCallIds: ['measure-second'] })],
        ];
        const requestTurn = vi.fn();
        for (const toolCalls of turns) {
            requestTurn.mockResolvedValueOnce({ status: 'complete', toolCalls });
        }
        const executeExpansion = vi.fn((call: ToolCallResult, ids: { callId: string; turn: number; ordinal: number }) =>
            executeRecipeExpansion({ call, ...ids, context: preview.context, revision })
        );
        const result = await runApplicationOwnedToolLoop({
            loopId: 'repeat-recipe',
            terminalToolNames: new Set(['command.batch.propose']),
            requestTurn,
            recipe: { toolName: 'recipe.expand', revision, execute: executeExpansion },
            measurement: {
                toolName: 'analysis.measure',
                revision,
                execute: (call, ids) =>
                    executeAnalysisMeasure({
                        call,
                        ...ids,
                        projectRevision: revision,
                        sections: [],
                        preview: { ...preview, retainedCompilations: ids.retainedCompilations },
                    }),
            },
        });
        expect(result.status).toBe('complete');
        expect(executeExpansion).toHaveBeenCalledTimes(1);
        expect(
            result.receipts
                .filter((receipt) => receipt.toolName === 'analysis.measure')
                .map((receipt) => receipt.status)
        ).toEqual(['success', 'success']);
    });
});

describe('recipe previews retain existing render controls', () => {
    it('releases a refused budget preview so the next measurement can run', async () => {
        const refused = await measureRecipe({ admit: () => ({ status: 'refused', category: 'maxRenderJobs' }) });
        expect(refused).toMatchObject({
            commands: null,
            measuredPreview: null,
            receipt: { status: 'failure', error: { code: 'measurement-budget-exhausted' } },
        });
        expect(engine.renderTrackSubgraphOffline).not.toHaveBeenCalled();
        expect((await measureRecipe()).receipt.status).toBe('success');
    });

    it('settles cancellation, retains no preview identity, and releases the isolated workspace', async () => {
        const controller = new AbortController();
        const settle = vi.fn();
        engine.renderTrackSubgraphOffline.mockImplementationOnce(async (request: SubgraphRequest) => {
            controller.abort();
            return renderSubgraph(request);
        });
        const read = await measureRecipe({ signal: controller.signal, admit: () => ({ status: 'admitted', settle }) });
        expect(read).toMatchObject({
            commands: null,
            measuredPreview: null,
            receipt: { status: 'failure', error: { code: 'cancelled' } },
        });
        expect(settle).toHaveBeenCalledTimes(1);
        expect((await measureRecipe()).receipt.status).toBe('success');
    });
});

describe('real caller preview measurement refinement and safety', () => {
    function queryCall(): ToolCallResult {
        return { id: 'sequence-query', name: 'project.query', arguments: { type: 'project-summary' } };
    }

    function scriptOpportunity(revision: string, calls: ToolCallResult[] = [recipePreviewCall()]) {
        scriptTurns(revision, [
            [queryCall()],
            [recipeExpansionCall()],
            calls,
            [proposeCall({ commands: [], compiledCallIds: ['expand-1'] })],
        ]);
    }

    function assertUnchanged(before: { tracks: unknown; history: unknown; transport: unknown; revision: string }) {
        expect(trackStore.value).toEqual(before.tracks);
        expect(undoHistoryStore.value).toEqual(before.history);
        expect(transportStore.value).toEqual(before.transport);
        expect(captureProjectRevision()).toBe(before.revision);
    }

    function captureBefore() {
        return {
            tracks: structuredClone(trackStore.value),
            history: structuredClone(undoHistoryStore.value),
            transport: structuredClone(transportStore.value),
            revision: captureProjectRevision(),
        };
    }

    it.each(['improve', 'decline'] as const)(
        'uses measured loudness to %s a candidate without an early write',
        async (outcome) => {
            markerStore.set({
                markers: [],
                sections: [{ id: 'passage', name: 'Passage', startBeat: 0, endBeat: 8, color: '#ffffff' }],
            });
            const state = trackStore.value;
            if (state === null) {
                throw new TypeError('Expected tracks');
            }
            trackStore.set({
                ...state,
                tracks: state.tracks.map((track) => (track.id === 'bass' ? { ...track, gain: 0.4 } : track)),
            });
            flushAutomergeStorageWrites();
            const before = captureBefore();
            const projectBefore = structuredClone(projectStore.value);
            const prompt = 'Make Drums match Bass loudness over Passage';
            engine.renderTrackSubgraphOffline.mockImplementation(async (request: SubgraphRequest) => {
                const target = request.renderTracks.find((track) => track.id === request.targetTrackId);
                if (target === undefined) {
                    throw new TypeError('Expected rendered target');
                }
                const level = target.devices.reduce(
                    (sum, device) => sum + (device.parameterValues['gain-level'] ?? 0),
                    0
                );
                return sineBuffer(0.5 * target.gain * 10 ** (level / 20), SAMPLE_RATE, 4);
            });
            const scope = { kind: 'tracks', ids: ['drums', 'bass'] };
            const call = (id: string, level: number) => {
                const proposal = proposalOf(lowerGain(DRUMS_GAIN_ID, level));
                return { ...measureCallFor(id, proposal), arguments: { ...previewArgs(proposal), scope } };
            };
            scriptTurns(
                before.revision,
                [
                    [
                        call('poor', -12),
                        {
                            id: 'search',
                            name: 'agent.command-index.search',
                            arguments: { intent: 'match track loudness' },
                        },
                    ],
                ],
                'match',
                prompt
            );
            let improvedLevel = Number.NaN;
            let firstError = Number.NaN;
            vi.mocked(generateToolPlanningOutcome).mockImplementationOnce(
                async (
                    _system,
                    _user,
                    _schemas,
                    _a,
                    _b,
                    _c,
                    _d,
                    _e,
                    _f,
                    options: Parameters<typeof generateToolPlanningOutcome>[9]
                ) => {
                    const history: HostedTurnHistory | undefined = options?.history;
                    const receipt = history?.flatMap((turn) => turn.receipts).find((entry) => entry.callId === 'poor');
                    expect(receipt).toMatchObject({
                        status: 'success',
                        revision: before.revision,
                        callId: 'poor',
                        toolName: 'analysis.measure',
                        data: {
                            subject: 'preview',
                            scope,
                            range: { startBeat: 0, endBeat: 8 },
                            commands: [
                                {
                                    name: 'setDeviceParameter',
                                    arguments: { deviceId: DRUMS_GAIN_ID, paramId: 'gain-level', value: -12 },
                                },
                            ],
                        },
                    });
                    const data = receipt?.data as {
                        targets: Array<{
                            targetId: string;
                            preview: { integratedLoudness: { value: number } };
                            baseline: { integratedLoudness: { value: number } };
                            deltas: { integratedLoudness: { delta: number } };
                        }>;
                    };
                    const drums = data.targets.find((target) => target.targetId === 'drums');
                    const bass = data.targets.find((target) => target.targetId === 'bass');
                    if (drums === undefined || bass === undefined) {
                        throw new TypeError('Expected both measured targets');
                    }
                    expect(drums.deltas.integratedLoudness.delta).toBeCloseTo(-12, 1);
                    expect(
                        drums.preview.integratedLoudness.value - drums.baseline.integratedLoudness.value
                    ).toBeCloseTo(-12, 1);
                    expect(bass.preview.integratedLoudness.value).toBeCloseTo(
                        bass.baseline.integratedLoudness.value,
                        4
                    );
                    expect(
                        Math.abs(drums.preview.integratedLoudness.value - bass.preview.integratedLoudness.value)
                    ).toBeGreaterThan(1);
                    firstError = Math.abs(
                        drums.preview.integratedLoudness.value - bass.preview.integratedLoudness.value
                    );
                    improvedLevel =
                        -12 + bass.preview.integratedLoudness.value - drums.preview.integratedLoudness.value;
                    if (outcome === 'decline') {
                        return {
                            status: 'complete',
                            proposal: null,
                            toolCalls: [
                                {
                                    id: 'decline',
                                    name: 'command.batch.decline',
                                    arguments: {
                                        kind: 'unsupported',
                                        reason: 'The measured candidate does not match the reference.',
                                        questions: [],
                                    },
                                },
                            ],
                            providerTurn: { provider: 'openai', assistantItems: null },
                        };
                    }
                    return {
                        status: 'complete',
                        toolCalls: [call('improved', improvedLevel)],
                        proposal: null,
                        providerTurn: { provider: 'openai', assistantItems: null },
                    };
                }
            );
            vi.mocked(generateToolPlanningOutcome).mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [proposeCall({ commands: [], compiledCallIds: ['improved'] })],
                proposal: null,
                providerTurn: { provider: 'openai', assistantItems: null },
            });
            const planned = await parsePromptToActions({
                prompt,
                context: getProjectContext(),
                projectRevision: before.revision,
                streamIdentity: { runId: RUN_ID, requestId: 'refinement', cancellationGeneration: 0 },
            });
            const renderRequests = engine.renderTrackSubgraphOffline.mock.calls.map(([request]) => request);
            expect(renderRequests).toHaveLength(outcome === 'improve' ? 8 : 4);
            for (const request of renderRequests) {
                expect(request).toMatchObject({ startBeat: 0, endBeat: 8 });
            }
            if (outcome === 'decline') {
                expect(planned.planningOutcome).toMatchObject({
                    kind: 'unsupported',
                    reason: 'The measured candidate does not match the reference.',
                });
                expect(planned.actions).toEqual([]);
                assertUnchanged(before);
                expect(projectStore.value).toEqual(projectBefore);
                return;
            }
            expect(planned.rejectionReason).toBeUndefined();
            const improvedReceipt = planned.applicationToolReceipts?.find((receipt) => receipt.callId === 'improved');
            expect(improvedReceipt).toMatchObject({
                status: 'success',
                revision: before.revision,
                data: {
                    subject: 'preview',
                    scope,
                    range: { startBeat: 0, endBeat: 8 },
                    commands: [
                        {
                            name: 'setDeviceParameter',
                            arguments: { deviceId: DRUMS_GAIN_ID, paramId: 'gain-level', value: improvedLevel },
                        },
                    ],
                },
            });
            expect(planned.actions).toMatchObject([
                {
                    type: 'setDeviceParameter',
                    payload: { deviceId: DRUMS_GAIN_ID, paramId: 'gain-level', value: improvedLevel },
                },
            ]);
            const preview = planned.measuredPreview;
            expect(preview).toMatchObject({
                revision: before.revision,
                scope,
                range: { startBeat: 0, endBeat: 8 },
                provenance: { origin: 'planner', callId: 'improved', runId: RUN_ID },
            });
            const drums = preview?.targets.find((target) => target.targetId === 'drums')?.preview.integratedLoudness;
            const bass = preview?.targets.find((target) => target.targetId === 'bass')?.preview.integratedLoudness;
            if (
                drums?.status !== 'measured' ||
                bass?.status !== 'measured' ||
                typeof drums.value !== 'number' ||
                typeof bass.value !== 'number'
            ) {
                throw new TypeError('Expected measured loudness');
            }
            expect(Math.abs(drums.value - bass.value)).toBeLessThan(firstError);
            expect(improvedLevel).not.toBeCloseTo(-12, 1);
            assertUnchanged(before);
            expect(projectStore.value).toEqual(projectBefore);
            const confirmationId = persistForApproval(planned, before.revision, prompt, true);
            expect(getAgentApprovalView({ confirmationId })).toMatchObject({
                canConfirm: true,
                metricGoals: { status: 'not-required' },
            });
            const audition = resolveMeasuredPreviewAudition({ confirmationId, targetId: 'drums' });
            if (audition.status !== 'available') {
                throw new TypeError(audition.reason);
            }
            expect(audition.baseline.buffer).not.toBe(audition.preview.buffer);
            expect(audition.baseline.buffer.duration).toBe(4);
            expect(audition.preview.buffer.duration).toBe(4);
            expect(audition.baseline.buffer.length).toBe(4 * SAMPLE_RATE);
            expect(audition.preview.buffer.length).toBe(4 * SAMPLE_RATE);
            expect(audition.baseline.gain).toBeCloseTo(10 ** (improvedLevel / 20), 2);
            expect(audition.preview.gain).toBe(1);
            const pair = preview?.targets.find((target) => target.targetId === 'drums')?.audition;
            if (pair === undefined) {
                throw new TypeError('Expected retained original and candidate renders');
            }
            const kept = getAgentAuditionPair({
                baselineAddress: pair.baseline.artifact.contentAddress,
                previewAddress: pair.preview.artifact.contentAddress,
            });
            const baseline = kept?.baseline;
            const candidate = kept?.preview;
            expect(baseline?.sourceRevision).toBe(before.revision);
            expect(candidate?.sourceRevision).toBe(before.revision);
            expect(audition.baseline.buffer).toBe(baseline?.buffer);
            expect(audition.preview.buffer).toBe(candidate?.buffer);
            expect(baseline?.buffer).not.toBe(candidate?.buffer);
            expect(await confirmPendingChatActions({ confirmationId })).toMatchObject({ status: 'executed' });
            expect(drumsLevel()).toBeCloseTo(improvedLevel, 4);
            const history = undoHistoryStore.value;
            if (history === null) {
                throw new TypeError('Expected undo history');
            }
            expect(history.past).toHaveLength(1);
            expect(await undo()).toMatchObject({ headConsumed: true });
            expect(trackStore.value).toEqual(before.tracks);
            expect(projectStore.value).toEqual(projectBefore);
        }
    );

    it('keeps a valid blocked plan when the genuine raw preview receipt exceeds the unchanged per-call bound', async () => {
        const state = trackStore.value;
        if (state === null) {
            throw new TypeError('Expected configured source tracks.');
        }
        const extraIds = Array.from({ length: 2 }, (_, index) => `receipt-track-${String(index)}`);
        // Bounded IDs and distinct controls overflow the genuine receipt without violating scope or composition limits.
        const devices = Array.from({ length: 16 }, (_, index) => ({
            ...gainDevice(`gain-${String(index)}-${'a'.repeat(200)}`),
            name: `Receipt Gain ${String(index)}`,
        }));
        trackStore.set({
            ...state,
            tracks: [
                ...state.tracks.map((track) =>
                    track.id === 'drums' ? { ...track, devices: [...track.devices, ...devices] } : track
                ),
                ...extraIds.map((id) => createTrack({ id, name: id, kind: 'audio' })),
            ],
        });
        flushAutomergeStorageWrites();
        // Both measurements make eight full-metric renders. Half a second each still clears the
        // integrated and momentary loudness gates and keeps the receipt over the per-call bound
        // while fitting the default deadline on a loaded CI runner.
        engine.renderTrackSubgraphOffline.mockImplementation((request: SubgraphRequest) =>
            renderSubgraph(request, 0.5)
        );
        const before = captureBefore();
        const proposal = {
            schemaVersion: 1,
            items: devices.map((device, index) => ({
                id: `receipt-step-${String(index)}`,
                name: 'setDeviceParameter',
                arguments: { paramId: 'gain-level', value: -1 },
                selector: {
                    targetArgument: 'deviceId',
                    entity: 'device',
                    where: { name: device.name },
                    quantity: { unit: 'targets', exactly: 1 },
                },
            })),
        };
        const argumentsValue = {
            subject: 'preview',
            proposal,
            scope: { kind: 'tracks', ids: ['drums', 'bass', ...extraIds] },
            range: RANGE,
        };
        const raw = await measure(argumentsValue, before.revision);
        expect(raw.receipt).toMatchObject({ status: 'success', error: null });
        expect(new TextEncoder().encode(JSON.stringify(raw.receipt)).byteLength).toBeGreaterThan(
            APPLICATION_OWNED_TOOL_LOOP_LIMITS.maxReceiptBytesPerCall
        );
        engine.renderTrackSubgraphOffline.mockClear();
        scriptTurns(before.revision, [
            [queryCall()],
            [recipeExpansionCall()],
            [{ id: 'oversized-preview', name: 'analysis.measure', arguments: argumentsValue }],
            [proposeCall({ commands: [], compiledCallIds: ['expand-1'] })],
        ]);
        const planned = await parsePromptToActions({
            prompt: PROMPT,
            context: getProjectContext(),
            projectRevision: before.revision,
        });
        expect(planned.rejectionReason).toBeUndefined();
        expect(generateToolPlanningOutcome).toHaveBeenCalledTimes(4);
        expect(
            planned.applicationToolReceipts?.find((receipt) => receipt.callId === 'oversized-preview')
        ).toMatchObject({ status: 'failure', data: null, error: { code: 'tool-receipt-too-large' } });
        expect(planned.measuredPreview).toBeUndefined();
        expect(engine.renderTrackSubgraphOffline).toHaveBeenCalledTimes(8);
        const confirmationId = persistForApproval(planned, before.revision);
        expect(getAgentApprovalView({ confirmationId })).toMatchObject({
            status: 'proposed',
            canConfirm: true,
            metricGoals: { status: 'not-required' },
        });
        assertUnchanged(before);
    });

    it('cancels a held real measurement before receipt admission without a later proposal or write', async () => {
        const before = captureBefore();
        const controller = new AbortController();
        const entered = Promise.withResolvers<void>();
        const released = Promise.withResolvers<void>();
        engine.renderTrackSubgraphOffline.mockImplementationOnce(async (request: SubgraphRequest) => {
            entered.resolve();
            await released.promise;
            return renderSubgraph(request);
        });
        scriptOpportunity(before.revision);
        const pending = parsePromptToActions({
            prompt: PROMPT,
            context: getProjectContext(),
            projectRevision: before.revision,
            signal: controller.signal,
        });
        await entered.promise;
        controller.abort();
        released.resolve();
        const planned = await pending;
        expect(planned.actions).toEqual([]);
        expect(planned.requiresConfirmation).toBe(false);
        expect(generateToolPlanningOutcome).toHaveBeenCalledTimes(3);
        expect(planned.applicationToolReceipts?.some((receipt) => receipt.callId === 'measure-recipe')).toBe(false);
        assertUnchanged(before);
    });

    it('refuses a provider-named measurement before dispatch when the actual caller has no executor', async () => {
        const before = captureBefore();
        scriptTurns('', [
            [{ id: 'unavailable-measure', name: 'analysis.measure', arguments: { scope: DRUMS_SCOPE, range: RANGE } }],
        ]);
        const planned = await parsePromptToActions({ prompt: PROMPT, context: getProjectContext() });
        expect(planned.rejectionReason).toBe(
            'Provider planning rejected: Provider requested an unavailable application tool.'
        );
        expect(planned.actions).toEqual([]);
        expect(planned.requiresConfirmation).toBe(false);
        expect(generateToolPlanningOutcome).toHaveBeenCalledTimes(1);
        expect(
            planned.applicationToolReceipts?.some((receipt) => receipt.toolName === 'analysis.measure') ?? false
        ).toBe(false);
        expect(engine.renderTrackSubgraphOffline).not.toHaveBeenCalled();
        assertUnchanged(before);
    });
});

describe('repeating a committed single-recipe measured preview', () => {
    beforeEach(() => {
        markerStore.set({
            markers: [],
            sections: [{ id: 'passage', name: 'Passage', startBeat: 0, endBeat: 8, color: '#ffffff' }],
        });
    });

    afterEach(() => {
        for (const track of trackStore.value?.tracks ?? []) {
            removeTrackStrip(track.id);
        }
    });

    function addTestTracks(tracks: Track[]): void {
        const current = trackStore.value?.tracks ?? [];
        trackStore.set({
            tracks: [...current, ...tracks],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
    }

    function scriptSingleRecipePreview(options: {
        revision: string;
        recipeId?: string;
        recipeCall: ToolCallResult;
        previewArgs: Record<string, unknown>;
        extraCommands?: ReadonlyArray<Readonly<Record<string, unknown>>>;
        trackId?: string;
        prompt?: string;
    }): void {
        const planning = vi.mocked(generateToolPlanningOutcome);
        const firstTurn: ToolCallResult[] = [options.recipeCall];
        if ((options.extraCommands?.length ?? 0) > 0) {
            firstTurn.push({
                id: 'discover-extra',
                name: 'agent.catalog.discover',
                arguments: { category: 'command', names: ['setDeviceParameter'] },
            });
        }
        planning
            .mockResolvedValueOnce({
                status: 'complete',
                toolCalls: firstTurn,
                proposal: null,
                providerTurn: { provider: 'openai', assistantItems: null },
            })
            .mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [{ id: 'measure-recipe', name: 'analysis.measure', arguments: options.previewArgs }],
                proposal: null,
                providerTurn: { provider: 'openai', assistantItems: null },
            })
            .mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    proposeCall({ commands: options.extraCommands ?? [], compiledCallIds: ['measure-recipe'] }),
                ],
                proposal: null,
                providerTurn: { provider: 'openai', assistantItems: null },
            });
    }

    function recipePreviewArgs(extra: Record<string, unknown> = {}): Record<string, unknown> {
        return {
            scope: DRUMS_SCOPE,
            range: RANGE,
            metrics: ['transientDensity'],
            subject: 'preview',
            recipeCallId: 'expand-1',
            ...extra,
        };
    }

    async function planAndPersistRecipe(
        prompt = PROMPT,
        affectedIds: string[] = ['drums']
    ): Promise<{ planned: IntentResult; confirmationId: string }> {
        const revision = captureProjectRevision();
        const planned = await parsePromptToActions({
            prompt,
            context: getProjectContext(),
            projectRevision: revision,
            streamIdentity: { runId: RUN_ID, requestId: 'recipe-repeat', cancellationGeneration: 0 },
        });
        const failedReads = (planned.applicationToolReceipts ?? []).flatMap((receipt) =>
            receipt.error === null ? [] : [receipt.error.safeMessage]
        );
        expect({ rejection: planned.rejectionReason ?? null, failedReads }).toEqual({
            rejection: null,
            failedReads: [],
        });
        const confirmationId = persistForApproval(planned, revision, prompt, true, affectedIds);
        return { planned, confirmationId };
    }

    it('drops recipeSource and measuredPreview from the approval view of an augmented batch', async () => {
        addTestTracks([createTrack({ id: 'drums-2', name: 'Drums 2', kind: 'audio' })]);
        const revision = captureProjectRevision();
        scriptSingleRecipePreview({
            revision,
            recipeCall: recipeExpansionCall(),
            previewArgs: recipePreviewArgs(),
            extraCommands: [{ name: 'setDeviceParameter', arguments: TRIM_EDIT }],
        });
        const { confirmationId } = await planAndPersistRecipe();
        expect(getAgentApprovalView({ confirmationId })).toMatchObject({ recipes: [], measuredPreview: null });
    });

    it('drops recipeSource and measuredPreview from the approval view when a measured value changes before persistence', async () => {
        addTestTracks([createTrack({ id: 'drums-2', name: 'Drums 2', kind: 'audio' })]);
        const revision = captureProjectRevision();
        scriptSingleRecipePreview({
            revision,
            recipeCall: recipeExpansionCall(),
            previewArgs: recipePreviewArgs(),
        });
        const planned = await parsePromptToActions({
            prompt: PROMPT,
            context: getProjectContext(),
            projectRevision: revision,
        });
        expect(planned.measuredPreview?.recipeSource).toBeDefined();
        const actions = planned.actions.map((action) => {
            if (action.type === 'setDeviceParameter' && action.payload.paramId === 'comp-threshold') {
                return { ...action, payload: { ...action.payload, value: -20 } };
            }
            return action;
        });
        const confirmationId = persistForApproval({ ...planned, actions }, revision, PROMPT, true);
        expect(getAgentApprovalView({ confirmationId })).toMatchObject({ recipes: [], measuredPreview: null });
    });

    it('drops recipeSource from a subset reproposal even when the digest matches', async () => {
        addTestTracks([createTrack({ id: 'drums-2', name: 'Drums 2', kind: 'audio' })]);
        const revision = captureProjectRevision();
        scriptSingleRecipePreview({
            revision,
            recipeCall: recipeExpansionCall(),
            previewArgs: recipePreviewArgs(),
        });
        const { confirmationId } = await planAndPersistRecipe();
        vi.spyOn(batchDigest, 'digestCommandBatchContent').mockReturnValue('same-content-digest');
        const [deviceCommandId] = commandIdsOf(confirmationId);
        if (deviceCommandId === undefined) {
            throw new Error('Expected device command');
        }
        const reproposed = await reproposePendingChatActions({
            confirmationId,
            selectedIntentGroupIds: [deviceCommandId],
        });
        if (reproposed.status !== 'reproposed') {
            throw new Error(`Expected subset reproposal, got ${reproposed.status}`);
        }
        expect(getAgentApprovalView({ confirmationId: reproposed.confirmationId })?.recipes).toEqual([]);
        expect(
            getPendingActionConfirmation(reproposed.confirmationId)?.approvalSnapshot.measuredPreview?.recipeSource
        ).toBeUndefined();
    });
});
