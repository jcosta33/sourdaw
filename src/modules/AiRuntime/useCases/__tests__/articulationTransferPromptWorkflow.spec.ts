import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { markerStore, trackStore, type Clip, type Track } from '#/modules/Arrangement/stores';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { BUILTIN_DEVICE_TYPES } from '#/utils/builtinDeviceTypes';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { type ToolSchema } from '../../models/ToolDefinitions';
import { cloudSession } from '../../repositories/cloudLlm/cloudSession';
import { clearAiHistory } from '../../stores/aiActionHistoryStore';
import { chatStore } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    getPendingActionConfirmation,
} from '../../stores/pendingActionConfirmationStore';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { sendChatMessage as sendChatMessageWithoutDocumentFlush } from '../sendChatMessage';

import {
    AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON,
    ambiguousSameObjectDivergence,
    ambiguousSameObjectDivergenceMessage,
    configureAiWorkflowCommandPreflightFixture,
    resetAiWorkflowCommandPreflightFixture,
} from './aiWorkflowCommandPreflightFixture';
import { landProjectEdit } from './landProjectEdit';
import { literalMetricIntakeTurn } from './metricGoalWorkflowFixture';
import { withWorkflowCapabilitySelection } from './workflowCapabilitySelectionFixture';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

registerDeviceEnginePorts();

const PROMPT = 'Copy chorus-one articulation to chorus two without copying pitches or velocities.';
const PARAPHRASE =
    'Transfer note articulations from the first chorus into the matching second-chorus clips, leaving pitch and velocity intact.';

const runtimeMocks = vi.hoisted(() => {
    const backend: { value: 'cloud' | 'webllm' } = { value: 'webllm' };
    return {
        backend,
        fetch: vi.fn<typeof fetch>(),
        generateWebLlmCompletion: vi.fn(),
        transformPlan: { value: (plan: Array<{ name: string; arguments: Record<string, string> }>) => plan },
    };
});

vi.mock('../llmOrchestration/backendResolution/getBackendChain', () => ({
    getBackendChain: () => [runtimeMocks.backend.value],
}));

vi.mock('../llmOrchestration/backendResolution/helpers', () => ({
    resolveBackend: () => runtimeMocks.backend.value,
}));

vi.mock('../../repositories/webLlm/generateWebLlmCompletion', () => ({
    generateWebLlmCompletion: runtimeMocks.generateWebLlmCompletion,
}));

vi.mock('../../repositories/webLlm/isWebLlmLoaded', () => ({
    isWebLlmLoaded: () => true,
}));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function createClip(id: string, trackId: string, name: string, startBeat: number, endBeat: number): Clip {
    return {
        id,
        trackId,
        name,
        startBeat,
        endBeat,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
    };
}

function createTrack(
    trackId = 'track-strings',
    name = 'Strings',
    kind: Track['kind'] = 'midi',
    clipPrefix = 'clip'
): Track {
    return {
        id: trackId,
        name,
        kind,
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ffffff',
        clips: [
            createClip(`${clipPrefix}-chorus-one`, trackId, `${name} Chorus One`, 0, 16),
            createClip(`${clipPrefix}-chorus-two`, trackId, `${name} Chorus Two`, 16, 32),
        ],
        devices:
            kind === 'midi'
                ? [
                      {
                          id: `${trackId}-levain`,
                          name: 'Levain',
                          type: 'levain',
                          bypassed: false,
                          parameterValues: {},
                      },
                  ]
                : [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 72,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: '',
        alternatives: [],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

function addSecondMidiAndAudioTracks(): void {
    const current = trackStore.value;
    if (!current) {
        throw new TypeError('Expected track state');
    }
    trackStore.set({
        ...current,
        tracks: [
            ...current.tracks,
            createTrack('track-brass', 'Brass', 'midi', 'brass'),
            createTrack('track-audio-fx', 'Audio FX', 'audio', 'audio-fx'),
        ],
    });
    const midi = midiStore.value;
    if (!midi) {
        throw new TypeError('Expected MIDI state');
    }
    midiStore.set({
        ...midi,
        notesByClipId: {
            ...midi.notesByClipId,
            'brass-chorus-one': [
                Object.assign(
                    { id: 'brass-source', pitch: 48, startBeat: 2, duration: 1, velocity: 118 },
                    { articulation: 'marcato' }
                ),
                Object.assign(
                    { id: 'brass-source-late', pitch: 55, startBeat: 6, duration: 1, velocity: 106 },
                    { articulation: 'staccato' }
                ),
            ],
            'brass-chorus-two': [
                Object.assign(
                    { id: 'brass-target', pitch: 50, startBeat: 2, duration: 1, velocity: 68 },
                    { articulation: 'legato' }
                ),
                Object.assign(
                    { id: 'brass-target-late', pitch: 57, startBeat: 6, duration: 1, velocity: 75 },
                    { articulation: 'sustain' }
                ),
            ],
        },
    });
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getProviderSection(userMessage: string, section: string): Record<string, unknown> {
    const match = new RegExp(String.raw`^${section}:\n(?<payload>.+)$`, 'mu').exec(userMessage);
    const payload = match?.groups?.payload;
    if (!payload) {
        throw new TypeError(`Expected ${section} in provider request`);
    }
    const parsed: unknown = JSON.parse(payload);
    if (!isRecord(parsed)) {
        throw new TypeError(`Expected object-shaped ${section}`);
    }
    return parsed;
}

function getProviderContext(userMessage: string): Record<string, unknown> {
    const schemas = getProviderSection(userMessage, 'capability_schemas');
    if (typeof schemas.availableCapabilities !== 'string') {
        throw new TypeError('Expected serialized available capabilities in provider request');
    }
    const capabilities: unknown = JSON.parse(schemas.availableCapabilities);
    if (!isRecord(capabilities)) {
        throw new TypeError('Expected object-shaped available capabilities');
    }
    return { ...capabilities, projectRevision: getProviderSection(userMessage, 'revision_and_selection').revision };
}

function createProviderPlan(userMessage: string) {
    const context = getProviderContext(userMessage);
    if (typeof context.projectRevision !== 'string') {
        throw new TypeError('Expected revision-bound project context');
    }
    const capability = context.articulationTransferCapability;
    if (!isRecord(capability) || capability.baseRevision !== context.projectRevision) {
        throw new TypeError('Expected revision-bound MF-03 capability');
    }
    const allowedAction = capability.allowedAction;
    if (!isRecord(allowedAction) || !Array.isArray(allowedAction.exactClipPairs)) {
        throw new TypeError('Expected exact MF-03 clip-pair capability');
    }
    return allowedAction.exactClipPairs.map((pair) => {
        if (!isRecord(pair) || typeof pair.sourceClipId !== 'string' || typeof pair.targetClipId !== 'string') {
            throw new TypeError('Expected exact MF-03 source and target clip IDs');
        }
        return {
            name: 'copyMidiArticulations',
            arguments: { sourceClipId: pair.sourceClipId, targetClipId: pair.targetClipId },
        };
    });
}

function getApplicationToolReceipts(userMessage: string): unknown[] {
    const evidence = getProviderSection(userMessage, 'relevant_evidence');
    if (!Array.isArray(evidence.receipts)) {
        throw new TypeError('Expected serialized application tool receipts in provider request');
    }
    const receiptSummary = evidence.receipts.find(
        (receipt) =>
            isRecord(receipt) &&
            receipt.id === 'application-tool-loop' &&
            isRecord(receipt.summary) &&
            receipt.summary.truncated === false &&
            typeof receipt.summary.value === 'string'
    );
    if (!isRecord(receiptSummary) || !isRecord(receiptSummary.summary)) {
        throw new TypeError('Expected application tool receipt context in provider request');
    }
    const parsed: unknown = JSON.parse(String(receiptSummary.summary.value).split('\n').at(-1) ?? '');
    if (!isRecord(parsed) || !Array.isArray(parsed.receipts)) {
        throw new TypeError('Expected serialized application tool receipt list');
    }
    return parsed.receipts;
}

/** The receipts a hosted turn replays natively, one `tool` message per receipt, in wire order. */
function getReplayedToolReceipts(requestBody: string): unknown[] {
    const request: unknown = JSON.parse(requestBody);
    if (!isRecord(request) || !Array.isArray(request.messages)) {
        throw new TypeError('Expected hosted provider messages');
    }
    return request.messages.flatMap((message: unknown) => {
        if (!isRecord(message) || message.role !== 'tool' || typeof message.content !== 'string') {
            return [];
        }
        const receipt: unknown = JSON.parse(message.content);
        return [receipt];
    });
}

function assertDiscoveredCommandSchema(receipts: readonly unknown[]): void {
    const discovery = receipts.find((receipt) => isRecord(receipt) && receipt.toolName === 'agent.catalog.discover');
    if (
        !isRecord(discovery) ||
        discovery.status !== 'success' ||
        discovery.turn !== 2 ||
        !isRecord(discovery.data) ||
        discovery.data.schema !== 'sourdaw.agent-tool-catalog' ||
        discovery.data.schemaVersion !== 1 ||
        discovery.data.category !== 'command' ||
        discovery.data.truncated !== false ||
        !Array.isArray(discovery.data.items) ||
        !discovery.data.items.some(
            (item) =>
                isRecord(item) &&
                isRecord(item.function) &&
                item.function.name === 'copyMidiArticulations' &&
                isRecord(item.function.parameters)
        )
    ) {
        throw new TypeError('Expected disclosed copyMidiArticulations schema receipt');
    }
}

function getArticulationPlanScope(userMessage: string) {
    const context = getProviderContext(userMessage);
    const capability = context.articulationTransferCapability;
    if (
        !isRecord(capability) ||
        capability.baseRevision !== context.projectRevision ||
        !Array.isArray(capability.clipPairs) ||
        !Array.isArray(capability.protectedClipIds)
    ) {
        throw new TypeError('Expected complete revision-bound articulation-transfer scope');
    }
    const targetIds: string[] = [];
    const targetRanges: Array<{ startBeat: number; endBeat: number }> = [];
    const protectedTargetIds = capability.protectedClipIds.flatMap((id) => (typeof id === 'string' ? [id] : []));
    for (const pair of capability.clipPairs) {
        if (
            !isRecord(pair) ||
            typeof pair.trackId !== 'string' ||
            typeof pair.sourceClipId !== 'string' ||
            typeof pair.targetClipId !== 'string' ||
            !Array.isArray(pair.notePairs)
        ) {
            throw new TypeError('Expected exact articulation-transfer clip and note pairs');
        }
        targetIds.push(pair.trackId, pair.sourceClipId, pair.targetClipId);
        const noteStarts: number[] = [];
        for (const notePair of pair.notePairs) {
            if (
                !isRecord(notePair) ||
                typeof notePair.sourceNoteId !== 'string' ||
                typeof notePair.targetNoteId !== 'string' ||
                typeof notePair.relativeStartBeat !== 'number'
            ) {
                throw new TypeError('Expected exact articulation-transfer note-pair timing');
            }
            noteStarts.push(notePair.relativeStartBeat);
        }
        if (noteStarts.length === 0) {
            throw new TypeError('Expected articulation-transfer note-pair timing');
        }
        targetRanges.push({
            startBeat: Math.min(...noteStarts),
            endBeat: Math.max(...noteStarts),
        });
        protectedTargetIds.push(`${pair.targetClipId}:non-articulation`);
    }
    return {
        targetIds: [...new Set(targetIds)],
        targetRanges,
        protectedTargetIds,
        protectedRanges: [],
    };
}

function asCommandBatchProposal(
    userMessage: string,
    commands: readonly { name: string; arguments: Record<string, string> }[]
) {
    return [
        {
            name: 'command.batch.propose',
            arguments: {
                commands,
                plan: {
                    semantic: { classification: 'simple', uncertainty: [] },
                    objective: 'Copy articulations across the exact app-owned Chorus One to Chorus Two clip pairs.',
                    constraints: ['Preserve pitch, velocity, timing, expression, and every protected clip.'],
                    scope: getArticulationPlanScope(userMessage),
                    capabilityIds: ['copyMidiArticulations'],
                    assetIds: [],
                    alternatives: [],
                    validationStrategy: [
                        'Validate revision, exact clip pairs, note topology, and articulation support.',
                    ],
                    stoppingConditions: ['Stop if any clip, note, device, or protection precondition changes.'],
                },
            },
        },
    ];
}

function toolCallsResponse(calls: readonly { name: string; arguments: Record<string, unknown> }[]): Response {
    return new Response(
        JSON.stringify({
            choices: [
                {
                    finish_reason: 'tool_calls',
                    message: {
                        tool_calls: calls.map((call) => ({
                            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                        })),
                    },
                },
            ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
}

function createWebLlmResponder() {
    let turn = 0;
    return (systemPrompt: string, userMessage: string) => {
        if (turn === 0) {
            turn = 1;
            return Promise.resolve(JSON.stringify(literalMetricIntakeTurn(userMessage, systemPrompt)));
        }
        if (turn === 1) {
            turn = 2;
            return Promise.resolve(
                JSON.stringify([
                    {
                        name: 'agent.catalog.discover',
                        arguments: { category: 'command', names: ['copyMidiArticulations'] },
                    },
                ])
            );
        }
        turn = 0;
        assertDiscoveredCommandSchema(getApplicationToolReceipts(userMessage));
        const plan = runtimeMocks.transformPlan.value(createProviderPlan(userMessage));
        return Promise.resolve(
            JSON.stringify(
                withWorkflowCapabilitySelection('articulation-transfer', asCommandBatchProposal(userMessage, plan))
            )
        );
    };
}

function createHostedResponder(): (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch> {
    let turn = 0;
    return (_input, init) => {
        if (typeof init?.body !== 'string') {
            throw new TypeError('Expected hosted provider request body');
        }
        if (turn === 0) {
            turn = 1;
            const request = JSON.parse(init.body) as { tools: ToolSchema[] };
            return Promise.resolve(
                toolCallsResponse(literalMetricIntakeTurn(getHostedUserMessage(init.body), request.tools))
            );
        }
        if (turn === 1) {
            turn = 2;
            return Promise.resolve(
                toolCallsResponse([
                    {
                        name: 'agent.catalog.discover',
                        arguments: { category: 'command', names: ['copyMidiArticulations'] },
                    },
                ])
            );
        }
        turn = 0;
        const userMessage = getHostedUserMessage(init.body);
        assertDiscoveredCommandSchema(getReplayedToolReceipts(init.body));
        const plan = runtimeMocks.transformPlan.value(createProviderPlan(userMessage));
        return Promise.resolve(
            toolCallsResponse(
                withWorkflowCapabilitySelection('articulation-transfer', asCommandBatchProposal(userMessage, plan))
            )
        );
    };
}

function getHostedUserMessage(body: string): string {
    const request: unknown = JSON.parse(body);
    if (!isRecord(request) || !Array.isArray(request.messages)) {
        throw new TypeError('Expected hosted provider messages');
    }
    const userMessage = request.messages.find(
        (message) => isRecord(message) && message.role === 'user' && typeof message.content === 'string'
    );
    if (!isRecord(userMessage) || typeof userMessage.content !== 'string') {
        throw new TypeError('Expected hosted provider user message');
    }
    return userMessage.content;
}

function useHostedFixture(): void {
    runtimeMocks.backend.value = 'cloud';
    runtimeMocks.fetch.mockImplementation(createHostedResponder());
}

function getConfirmationId(): string {
    return (
        chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)?.pendingActionConfirmationId ??
        ''
    );
}

async function sendChatMessage(prompt: string): Promise<void> {
    flushAutomergeStorageWrites();
    await sendChatMessageWithoutDocumentFlush(prompt);
}

describe('MF-03 articulation transfer prompt workflow', () => {
    beforeEach(async () => {
        configureAiWorkflowCommandPreflightFixture();
        setNotificationEventBus({ emit: () => Promise.resolve(), on: () => () => undefined });
        vi.clearAllMocks();
        runtimeMocks.backend.value = 'webllm';
        runtimeMocks.transformPlan.value = (plan) => plan;
        runtimeMocks.generateWebLlmCompletion.mockImplementation(createWebLlmResponder());
        vi.stubGlobal('fetch', runtimeMocks.fetch);
        await cloudSession.clear();
        await cloudSession.replace_runtime({
            provider: 'openai-compatible',
            authentication: 'none',
            session_id: null,
            model: 'fixture-model',
            base_url: 'http://localhost:1234/v1',
        });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('MF-03 articulation workflow test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getMidiNoteTransformHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        clearAiHistory();
        clearPendingActionConfirmations();
        landProjectEdit(() => {
            trackStore.set({ tracks: [createTrack()], selectedTrackId: null, ghostClips: [] });
            markerStore.set({
                markers: [],
                sections: [
                    { id: 'section-chorus-one', name: 'Chorus One', startBeat: 0, endBeat: 16, color: '#ffffff' },
                    { id: 'section-chorus-two', name: 'Chorus Two', startBeat: 16, endBeat: 32, color: '#ffffff' },
                ],
            });
            midiStore.set({
                notesByClipId: {
                    'clip-chorus-one': [
                        Object.assign(
                            { id: 'source-high', pitch: 67, startBeat: 4, duration: 1, velocity: 96 },
                            { articulation: 'marcato' }
                        ),
                        Object.assign(
                            { id: 'source-low', pitch: 60, startBeat: 0, duration: 1, velocity: 110 },
                            { articulation: 'staccato' }
                        ),
                    ],
                    'clip-chorus-two': [
                        Object.assign(
                            { id: 'target-low', pitch: 62, startBeat: 0, duration: 1, velocity: 72 },
                            { articulation: 'legato' }
                        ),
                        Object.assign(
                            { id: 'target-high', pitch: 69, startBeat: 4, duration: 1, velocity: 84 },
                            { articulation: 'sustain' }
                        ),
                    ],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
        });
        setNotificationEventBus({ emit: () => Promise.resolve(), on: () => () => undefined });
        chatStore.set({ messages: [], isGenerating: false, enableReasoning: true, chatMode: 'prompt' });
    });

    afterEach(() => {
        setNotificationEventBus({ emit: () => Promise.resolve(), on: () => () => undefined });
        resetAiWorkflowCommandPreflightFixture();
        clearPendingActionConfirmations();
        clearHandlerRegistry();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('MF-03 articulation workflow cleanup');
        removeCrdtDoc('root');
    });

    it('routes a semantic paraphrase to the articulation-transfer capability', async () => {
        await sendChatMessage(PARAPHRASE);
        expect(getConfirmationId(), JSON.stringify(chatStore.value?.messages)).not.toBe('');
    });

    it('copies only exact articulation state through confirmation and one Command write', async () => {
        await sendChatMessage(PROMPT);

        const confirmationId = getConfirmationId();
        expect(confirmationId).not.toBe('');
        const confirmation = getPendingActionConfirmation(confirmationId);
        expect(confirmation?.actions).toEqual([
            expect.objectContaining({
                type: 'copyMidiArticulations',
                payload: expect.objectContaining({
                    sourceClipId: 'clip-chorus-one',
                    targetClipId: 'clip-chorus-two',
                    notePairs: [
                        { sourceNoteId: 'source-low', targetNoteId: 'target-low' },
                        { sourceNoteId: 'source-high', targetNoteId: 'target-high' },
                    ],
                }),
            }),
        ]);
        const exactSemanticDiff =
            'Track "Strings" (track-strings): "Strings Chorus One" (clip-chorus-one) → "Strings Chorus Two" (clip-chorus-two); target note target-low from source-low articulation legato → staccato; target note target-high from source-high articulation sustain → marcato; preserve target pitches, velocities, timing, and expression';
        expect(confirmation?.actionLabels).toEqual([exactSemanticDiff]);
        expect(confirmation?.approvalSnapshot.actionLabels).toEqual([exactSemanticDiff]);
        expect(confirmation?.affectedIds).toEqual([
            'track-strings',
            'clip-chorus-one',
            'clip-chorus-two',
            'target-low',
            'target-high',
        ]);
        // `copyMidiArticulations` writes midi content through an uncertified handler,
        // so its midi-overlay preview is unsupported and the risk reason carries the
        // escalation alongside the registry's own broad-reversible reason.
        expect(confirmation?.risk).toEqual({
            level: 'broad-reversible',
            reason: 'This action can change a broad section of the project. Preview is unsupported for midi-overlay; explicit acceptance is required.',
        });

        expect(await confirmPendingChatActions({ confirmationId })).toEqual({ status: 'executed' });

        expect(midiStore.value?.notesByClipId['clip-chorus-two']).toEqual([
            {
                id: 'target-low',
                pitch: 62,
                startBeat: 0,
                duration: 1,
                velocity: 72,
                articulation: 'staccato',
            },
            {
                id: 'target-high',
                pitch: 69,
                startBeat: 4,
                duration: 1,
                velocity: 84,
                articulation: 'marcato',
            },
        ]);
        expect(getPendingActionConfirmation(confirmationId)).toMatchObject({
            status: 'executed',
            executionMode: 'atomic',
            executedActions: [
                {
                    actionType: 'copyMidiArticulations',
                    label: exactSemanticDiff,
                    executionKind: 'project',
                    affectedIds: ['track-strings', 'clip-chorus-one', 'clip-chorus-two', 'target-low', 'target-high'],
                    outcome: 'committed',
                },
            ],
        });
        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmationId
        );
        expect(receipt?.content).toContain(exactSemanticDiff);
        expect(receipt?.content).toContain(
            'Affected IDs: track-strings, clip-chorus-one, clip-chorus-two, target-low, target-high'
        );

        await undo();
        expect(midiStore.value?.notesByClipId['clip-chorus-two']?.map((note) => note.articulation)).toEqual([
            'legato',
            'sustain',
        ]);
        await redo();
        expect(midiStore.value?.notesByClipId['clip-chorus-two']?.map((note) => note.articulation)).toEqual([
            'staccato',
            'marcato',
        ]);
    });

    it('normalizes the hosted OpenAI-compatible plan from the same revision-bound capability', async () => {
        useHostedFixture();

        await sendChatMessage(PROMPT);

        const confirmation = getPendingActionConfirmation(getConfirmationId());
        expect(confirmation?.actions).toEqual([
            expect.objectContaining({
                type: 'copyMidiArticulations',
                payload: expect.objectContaining({
                    sourceClipId: 'clip-chorus-one',
                    targetClipId: 'clip-chorus-two',
                }),
            }),
        ]);
        expect(runtimeMocks.fetch).toHaveBeenCalledTimes(3);
    });

    it('normalizes a single-onset articulation-transfer target range', async () => {
        const state = midiStore.value!;
        midiStore.set({
            ...state,
            notesByClipId: {
                ...state.notesByClipId,
                'clip-chorus-one': [
                    Object.assign(
                        { id: 'source-low', pitch: 60, startBeat: 0, duration: 1, velocity: 110 },
                        { articulation: 'staccato' }
                    ),
                ],
                'clip-chorus-two': [
                    Object.assign(
                        { id: 'target-low', pitch: 62, startBeat: 0, duration: 1, velocity: 72 },
                        { articulation: 'legato' }
                    ),
                ],
            },
        });

        await sendChatMessage(PROMPT);

        const confirmationId = getConfirmationId();
        expect(confirmationId).not.toBe('');
        expect(getPendingActionConfirmation(confirmationId)?.actions).toEqual([
            expect.objectContaining({
                type: 'copyMidiArticulations',
                payload: expect.objectContaining({
                    sourceClipId: 'clip-chorus-one',
                    targetClipId: 'clip-chorus-two',
                    notePairs: [{ sourceNoteId: 'source-low', targetNoteId: 'target-low' }],
                }),
            }),
        ]);

        expect(await confirmPendingChatActions({ confirmationId })).toEqual({ status: 'executed' });
        expect(midiStore.value?.notesByClipId['clip-chorus-two']).toEqual([
            {
                id: 'target-low',
                pitch: 62,
                startBeat: 0,
                duration: 1,
                velocity: 72,
                articulation: 'staccato',
            },
        ]);
    });

    it('includes every unambiguous MIDI chorus pair and protects audio clips and non-articulation fields', async () => {
        landProjectEdit(addSecondMidiAndAudioTracks);

        await sendChatMessage(PROMPT);

        const confirmationId = getConfirmationId();
        const confirmation = getPendingActionConfirmation(confirmationId);
        expect(
            confirmation?.actions.map((action) => ({
                type: action.type,
                sourceClipId: action.type === 'copyMidiArticulations' ? action.payload.sourceClipId : null,
                targetClipId: action.type === 'copyMidiArticulations' ? action.payload.targetClipId : null,
            }))
        ).toEqual([
            {
                type: 'copyMidiArticulations',
                sourceClipId: 'clip-chorus-one',
                targetClipId: 'clip-chorus-two',
            },
            {
                type: 'copyMidiArticulations',
                sourceClipId: 'brass-chorus-one',
                targetClipId: 'brass-chorus-two',
            },
        ]);
        expect(confirmation?.protectedUnchanged).toEqual(
            expect.arrayContaining([
                { id: 'audio-fx-chorus-one', name: 'Audio FX Chorus One' },
                { id: 'audio-fx-chorus-two', name: 'Audio FX Chorus Two' },
                {
                    id: 'clip-chorus-two:non-articulation',
                    name: 'Strings Chorus Two pitches, velocities, timing, and expression',
                },
                {
                    id: 'brass-chorus-two:non-articulation',
                    name: 'Brass Chorus Two pitches, velocities, timing, and expression',
                },
            ])
        );

        await confirmPendingChatActions({ confirmationId });

        expect(midiStore.value?.notesByClipId['brass-chorus-two']).toEqual([
            {
                id: 'brass-target',
                pitch: 50,
                startBeat: 2,
                duration: 1,
                velocity: 68,
                articulation: 'marcato',
            },
            {
                id: 'brass-target-late',
                pitch: 57,
                startBeat: 6,
                duration: 1,
                velocity: 75,
                articulation: 'staccato',
            },
        ]);
    });

    it.each([
        ['omits the exact pair', () => []],
        [
            'duplicates the exact pair',
            (plan: Array<{ name: string; arguments: Record<string, string> }>) => [...plan, ...plan],
        ],
        [
            'enlarges the exact pair set',
            (plan: Array<{ name: string; arguments: Record<string, string> }>) => [
                ...plan,
                {
                    name: 'copyMidiArticulations',
                    arguments: { sourceClipId: 'clip-chorus-one', targetClipId: 'protected-clip' },
                },
            ],
        ],
    ])('rejects a provider plan that %s', async (_label, transform) => {
        runtimeMocks.transformPlan.value = transform;

        await sendChatMessage(PROMPT);

        expect(getConfirmationId()).toBe('');
        expect(midiStore.value?.notesByClipId['clip-chorus-two']?.map((note) => note.articulation)).toEqual([
            'legato',
            'sustain',
        ]);
    });

    it.each([
        [
            'locks the target clip',
            () => {
                const state = trackStore.value!;
                trackStore.set({
                    ...state,
                    tracks: state.tracks.map((track) => ({
                        ...track,
                        clips: track.clips.map((clip) =>
                            clip.id === 'clip-chorus-two' ? { ...clip, locked: true } : clip
                        ),
                    })),
                });
            },
        ],
        [
            'freezes the candidate track',
            () => {
                const state = trackStore.value!;
                trackStore.set({
                    ...state,
                    tracks: state.tracks.map((track) =>
                        track.id === 'track-strings' ? { ...track, frozen: true } : track
                    ),
                });
            },
        ],
        [
            'removes the target chorus clip',
            () => {
                const state = trackStore.value!;
                trackStore.set({
                    ...state,
                    tracks: state.tracks.map((track) => ({
                        ...track,
                        clips: track.clips.filter((clip) => clip.id !== 'clip-chorus-two'),
                    })),
                });
            },
        ],
        [
            'adds a second target chorus clip',
            () => {
                const state = trackStore.value!;
                trackStore.set({
                    ...state,
                    tracks: state.tracks.map((track) =>
                        track.id === 'track-strings'
                            ? {
                                  ...track,
                                  clips: [
                                      ...track.clips,
                                      createClip('clip-chorus-two-duplicate', track.id, 'Duplicate', 20, 28),
                                  ],
                              }
                            : track
                    ),
                });
            },
        ],
        [
            'changes the target note topology',
            () => {
                const state = midiStore.value!;
                midiStore.set({
                    ...state,
                    notesByClipId: {
                        ...state.notesByClipId,
                        'clip-chorus-two': state.notesByClipId['clip-chorus-two']!.map((note, index) =>
                            index === 0 ? { ...note, startBeat: 0.5 } : note
                        ),
                    },
                });
            },
        ],
    ])('fails closed before confirmation when project state %s', async (_label, mutateProject) => {
        mutateProject();

        await sendChatMessage(PROMPT);

        expect(getConfirmationId()).toBe('');
    });

    // The collaborator changed a source note this proposal reads, so the divergence port classifies
    // the conflict against that note rather than reporting that the project moved at all.
    it('invalidates a confirmed proposal after a collaborator changes a source articulation', async () => {
        await sendChatMessage(PROMPT);
        const confirmationId = getConfirmationId();
        landProjectEdit(() => {
            const state = midiStore.value!;
            midiStore.set({
                ...state,
                notesByClipId: {
                    ...state.notesByClipId,
                    'clip-chorus-one': state.notesByClipId['clip-chorus-one']!.map((note, index) =>
                        index === 0 ? { ...note, articulation: 'sustain' } : note
                    ),
                },
            });
        });

        await confirmPendingChatActions({ confirmationId });

        expect(getPendingActionConfirmation(confirmationId)).toMatchObject({
            status: 'invalidated',
            executedActions: [],
        });
        expect(midiStore.value?.notesByClipId['clip-chorus-two']?.map((note) => note.articulation)).toEqual([
            'legato',
            'sustain',
        ]);
    });

    // The local marker edit below lands on a new marker section, not on the plan's track or either
    // of its clips: the divergence port classifies it as non-overlapping, so the unchanged plan is
    // revalidated and rebound rather than discarded outright.
    it('asks for reapproval instead of discarding the proposal after an unrelated marker edit, then commits the unchanged plan on the second confirm', async () => {
        await sendChatMessage(PROMPT);
        const confirmationId = getConfirmationId();

        landProjectEdit(() => {
            const markers = markerStore.value;
            if (!markers) {
                throw new TypeError('Expected marker state');
            }
            markerStore.set({
                ...markers,
                sections: [
                    ...markers.sections,
                    { id: 'section-bridge', name: 'Bridge', startBeat: 32, endBeat: 40, color: '#ffffff' },
                ],
            });
        });

        const firstConfirm = await confirmPendingChatActions({ confirmationId });
        expect(firstConfirm).toMatchObject({
            status: 'reapproval_required',
            divergence: { kind: 'non-overlapping' },
        });
        expect(getPendingActionConfirmation(confirmationId)?.status).toBe('proposed');
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmationId)?.content
        ).toContain(
            'The project changed after the prior approval. Divergence was classified as non-overlapping; the unchanged command plan was revalidated and rebound to the current project revision. Review and confirm again:'
        );

        const secondConfirm = await confirmPendingChatActions({ confirmationId });
        expect(secondConfirm).toEqual({ status: 'executed' });

        expect(midiStore.value?.notesByClipId['clip-chorus-two']?.map((note) => note.articulation)).toEqual([
            'staccato',
            'marcato',
        ]);
        expect(markerStore.value?.sections.map((section) => section.id)).toContain('section-bridge');
    });

    it.each(BUILTIN_DEVICE_TYPES.filter((type) => type !== 'levain'))(
        'fails closed before confirmation when the target track holds only %s, which voices no per-note articulation',
        async (type) => {
            const state = trackStore.value!;
            trackStore.set({
                ...state,
                tracks: state.tracks.map((track) => ({
                    ...track,
                    devices: track.devices.map((device) => ({ ...device, type, name: type })),
                })),
            });
            // Articulation-less source notes skip the per-articulation mapping check, so only the
            // instrument's own answer can refuse the transfer.
            const midi = midiStore.value!;
            midiStore.set({
                ...midi,
                notesByClipId: {
                    ...midi.notesByClipId,
                    'clip-chorus-one': midi.notesByClipId['clip-chorus-one']!.map((note) => {
                        const { articulation: _articulation, ...legacyNote } = note;
                        return legacyNote;
                    }),
                },
            });

            await sendChatMessage(PROMPT);

            expect(getConfirmationId()).toBe('');
            expect(midiStore.value?.notesByClipId['clip-chorus-two']?.map((note) => note.articulation)).toEqual([
                'legato',
                'sustain',
            ]);
        }
    );

    it('fails closed before confirmation when a source articulation has no canonical runtime mapping', async () => {
        const state = midiStore.value!;
        midiStore.set({
            ...state,
            notesByClipId: {
                ...state.notesByClipId,
                'clip-chorus-one': state.notesByClipId['clip-chorus-one']!.map((note, index) =>
                    index === 0 ? { ...note, articulation: 'accent' } : note
                ),
            },
        });

        await sendChatMessage(PROMPT);

        expect(getConfirmationId()).toBe('');
        expect(midiStore.value?.notesByClipId['clip-chorus-two']?.map((note) => note.articulation)).toEqual([
            'legato',
            'sustain',
        ]);
    });

    it('keeps a grouped redo retryable when a collaborator changes a source articulation after undo', async () => {
        landProjectEdit(addSecondMidiAndAudioTracks);
        await sendChatMessage(PROMPT);
        await confirmPendingChatActions({ confirmationId: getConfirmationId() });
        await undo();
        const historyBeforeConflict = structuredClone(undoStore.value);
        const state = midiStore.value!;
        midiStore.set({
            ...state,
            notesByClipId: {
                ...state.notesByClipId,
                'brass-chorus-one': state.notesByClipId['brass-chorus-one']!.map((note) =>
                    note.id === 'brass-source' ? { ...note, articulation: 'sforzando' } : note
                ),
            },
        });

        await redo();

        expect(midiStore.value?.notesByClipId['clip-chorus-two']?.map((note) => note.articulation)).toEqual([
            'legato',
            'sustain',
        ]);
        expect(midiStore.value?.notesByClipId['brass-chorus-two']?.map((note) => note.articulation)).toEqual([
            'legato',
            'sustain',
        ]);
        expect(undoStore.value).toEqual(historyBeforeConflict);

        const conflictedState = midiStore.value!;
        midiStore.set({
            ...conflictedState,
            notesByClipId: {
                ...conflictedState.notesByClipId,
                'brass-chorus-one': conflictedState.notesByClipId['brass-chorus-one']!.map((note) =>
                    note.id === 'brass-source' ? { ...note, articulation: 'marcato' } : note
                ),
            },
        });
        await redo();
        expect(midiStore.value?.notesByClipId['clip-chorus-two']?.map((note) => note.articulation)).toEqual([
            'staccato',
            'marcato',
        ]);
        expect(midiStore.value?.notesByClipId['brass-chorus-two']?.map((note) => note.articulation)).toEqual([
            'marcato',
            'staccato',
        ]);
    });

    it.each([
        [
            'track freeze',
            () => {
                const state = trackStore.value!;
                trackStore.set({
                    ...state,
                    tracks: state.tracks.map((track) =>
                        track.id === 'track-strings' ? { ...track, frozen: true } : track
                    ),
                });
            },
        ],
        [
            'source clip lock',
            () => {
                const state = trackStore.value!;
                trackStore.set({
                    ...state,
                    tracks: state.tracks.map((track) => ({
                        ...track,
                        clips: track.clips.map((clip) =>
                            clip.id === 'clip-chorus-one' ? { ...clip, locked: true } : clip
                        ),
                    })),
                });
            },
        ],
        [
            'target clip lock',
            () => {
                const state = trackStore.value!;
                trackStore.set({
                    ...state,
                    tracks: state.tracks.map((track) => ({
                        ...track,
                        clips: track.clips.map((clip) =>
                            clip.id === 'clip-chorus-two' ? { ...clip, locked: true } : clip
                        ),
                    })),
                });
            },
        ],
    ])('keeps grouped undo retryable when replay eligibility changes through %s', async (_label, mutateGuard) => {
        landProjectEdit(addSecondMidiAndAudioTracks);
        await sendChatMessage(PROMPT);
        await confirmPendingChatActions({ confirmationId: getConfirmationId() });
        const eligibleTrackState = structuredClone(trackStore.value!);
        mutateGuard();
        const historyBeforeConflict = structuredClone(undoStore.value);

        await undo();

        expect(midiStore.value?.notesByClipId['clip-chorus-two']?.map((note) => note.articulation)).toEqual([
            'staccato',
            'marcato',
        ]);
        expect(midiStore.value?.notesByClipId['brass-chorus-two']?.map((note) => note.articulation)).toEqual([
            'marcato',
            'staccato',
        ]);
        expect(undoStore.value).toEqual(historyBeforeConflict);

        trackStore.set(eligibleTrackState);
        await undo();
        expect(midiStore.value?.notesByClipId['clip-chorus-two']?.map((note) => note.articulation)).toEqual([
            'legato',
            'sustain',
        ]);
        expect(midiStore.value?.notesByClipId['brass-chorus-two']?.map((note) => note.articulation)).toEqual([
            'legato',
            'sustain',
        ]);
    });

    it('keeps articulation-less legacy source notes compatible with guarded undo and redo', async () => {
        const state = midiStore.value!;
        midiStore.set({
            ...state,
            notesByClipId: {
                ...state.notesByClipId,
                'clip-chorus-one': state.notesByClipId['clip-chorus-one']!.map((note) => {
                    const { articulation: _articulation, ...legacyNote } = note;
                    return legacyNote;
                }),
            },
        });

        await sendChatMessage(PROMPT);
        await confirmPendingChatActions({ confirmationId: getConfirmationId() });
        expect(midiStore.value?.notesByClipId['clip-chorus-two']?.map((note) => note.articulation)).toEqual([
            undefined,
            undefined,
        ]);
        await undo();
        expect(midiStore.value?.notesByClipId['clip-chorus-two']?.map((note) => note.articulation)).toEqual([
            'legato',
            'sustain',
        ]);
        await redo();
        expect(midiStore.value?.notesByClipId['clip-chorus-two']?.map((note) => note.articulation)).toEqual([
            undefined,
            undefined,
        ]);
    });

    // The edit below conflicts with the second pair this proposal names, and the refusal says so:
    // the divergence port names the conflicted note, so a change elsewhere does not read the same.
    it('leaves no receipt or history residue when the project changes before confirmation', async () => {
        landProjectEdit(addSecondMidiAndAudioTracks);
        await sendChatMessage(PROMPT);
        const confirmationId = getConfirmationId();
        landProjectEdit(() => {
            const state = midiStore.value!;
            midiStore.set({
                ...state,
                notesByClipId: {
                    ...state.notesByClipId,
                    'brass-chorus-one': state.notesByClipId['brass-chorus-one']!.map((note) =>
                        note.id === 'brass-source' ? { ...note, articulation: 'sforzando' } : note
                    ),
                },
            });
        });

        expect(await confirmPendingChatActions({ confirmationId })).toEqual({
            status: 'invalidated',
            reason: AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON,
            divergence: ambiguousSameObjectDivergence(['brass-source']),
        });

        expect(midiStore.value?.notesByClipId['clip-chorus-two']?.map((note) => note.articulation)).toEqual([
            'legato',
            'sustain',
        ]);
        expect(midiStore.value?.notesByClipId['brass-chorus-two']?.map((note) => note.articulation)).toEqual([
            'legato',
            'sustain',
        ]);
        expect(getPendingActionConfirmation(confirmationId)).toMatchObject({
            status: 'invalidated',
            executedActions: [],
        });
        expect(undoStore.value?.past).toEqual([]);
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmationId)?.content
        ).toBe(ambiguousSameObjectDivergenceMessage(['brass-source']));
    });
});
