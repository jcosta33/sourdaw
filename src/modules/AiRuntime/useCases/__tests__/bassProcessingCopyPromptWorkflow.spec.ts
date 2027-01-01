import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    adjustmentLayerStore,
    markerStore,
    trackStore,
    type AdjustmentLayer,
    type Track,
} from '#/modules/Arrangement/stores';
import { getArrangementHandlers, runtimeGraphTopology, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import {
    readAudioEngine,
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
    scheduleAdjustmentLayers,
} from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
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
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { cloudSession } from '../../repositories/cloudLlm/cloudSession';
import { clearAiHistory } from '../../stores/aiActionHistoryStore';
import { chatStore } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    getPendingActionConfirmation,
} from '../../stores/pendingActionConfirmationStore';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { getProjectContext } from '../getProjectContext';
import { sendChatMessage } from '../sendChatMessage';
import { getBassProcessingCopyPromptScope } from '../workflowScopes/getBassProcessingCopyPromptScope';

import {
    configureAiWorkflowCommandPreflightFixture,
    resetAiWorkflowCommandPreflightFixture,
} from './aiWorkflowCommandPreflightFixture';
import { withWorkflowCapabilitySelection } from './workflowCapabilitySelectionFixture';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

registerDeviceEnginePorts();

const PROMPT =
    "Copy the bass processing from chorus one to chorus two while preserving chorus two's existing distortion automation.";
const PARAPHRASE =
    'Bring the first chorus bass-processing layers into the second chorus but keep its distortion automation untouched.';

type ProviderPlanCall = { name: string; arguments: Record<string, unknown> };
type ProviderPlanEntry = {
    layerId: string;
    startBeat: number;
    endBeat: number;
    blend: number;
    fadeInBeats: number;
    fadeOutBeats: number;
};
type BassProcessingCopyCapability = {
    baseRevision: unknown;
    actionType: 'addAdjustmentRegion';
    exactPlan: ProviderPlanEntry[];
    protectedObjectIds: string[];
};

const DEFAULT_PROTECTED_TARGET_IDS = ['track-lead-vocal', 'layer-vocal-reverb', 'auto-bass-distortion-drive'];

const providerPlan: readonly [ProviderPlanCall, ProviderPlanCall] = [
    {
        name: 'addAdjustmentRegion',
        arguments: {
            layerId: 'layer-bass-eq',
            startBeat: 48,
            endBeat: 64,
            blend: 0.75,
            fadeInBeats: 0.5,
            fadeOutBeats: 0.25,
        },
    },
    {
        name: 'addAdjustmentRegion',
        arguments: {
            layerId: 'layer-bass-compressor',
            startBeat: 48,
            endBeat: 64,
            blend: 1,
            fadeInBeats: 0,
            fadeOutBeats: 0,
        },
    },
];

const runtimeMocks = vi.hoisted(() => {
    const backend: { value: 'cloud' | 'webllm' } = { value: 'cloud' };
    return {
        backend,
        fetch: vi.fn<typeof fetch>(),
        generateWebLlmCompletion: vi.fn<(systemPrompt: string, userMessage: string) => Promise<string>>(),
        providerPlanFactory: {
            value: (_userMessage: string): ProviderPlanCall[] => [],
        },
        protectedTargetIdsFactory: {
            value: (_userMessage: string): string[] => [],
        },
        transformPlan: {
            value: (plan: ProviderPlanCall[]): ProviderPlanCall[] => plan,
        },
    };
});

vi.mock('../../models/ModelInfo', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../models/ModelInfo')>();
    return {
        ...actual,
        DEFAULT_WEBLLM_MODEL_ID: 'Qwen3-8B-q4f16_1-MLC',
        WEBLLM_PLANNING_MODEL_IDS: new Set(['Qwen3-8B-q4f16_1-MLC', 'Llama-3.1-70B-Instruct-q3f16_1-MLC']),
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

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProviderPlanEntry(value: unknown): value is ProviderPlanEntry {
    if (!isRecord(value)) {
        return false;
    }
    const { layerId, startBeat, endBeat, blend, fadeInBeats, fadeOutBeats } = value;
    return (
        typeof layerId === 'string' &&
        typeof startBeat === 'number' &&
        typeof endBeat === 'number' &&
        typeof blend === 'number' &&
        typeof fadeInBeats === 'number' &&
        typeof fadeOutBeats === 'number'
    );
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isBassProcessingCopyCapability(value: unknown): value is BassProcessingCopyCapability {
    if (!isRecord(value)) {
        return false;
    }
    return (
        value.actionType === 'addAdjustmentRegion' &&
        Array.isArray(value.exactPlan) &&
        value.exactPlan.every(isProviderPlanEntry) &&
        isStringArray(value.protectedObjectIds)
    );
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
    const available = schemas.availableCapabilities;
    if (typeof available !== 'string') {
        throw new TypeError('Expected serialized available capabilities in provider request');
    }
    const capabilities: unknown = JSON.parse(available);
    if (!isRecord(capabilities)) {
        throw new TypeError('Expected object-shaped available capabilities');
    }
    return { ...capabilities, projectRevision: getProviderSection(userMessage, 'revision_and_selection').revision };
}

function getBassProcessingCopyCapability(userMessage: string): BassProcessingCopyCapability {
    const context = getProviderContext(userMessage);
    const capability = context.bassProcessingCopyCapability;
    if (!isBassProcessingCopyCapability(capability) || capability.baseRevision !== context.projectRevision) {
        throw new TypeError('Expected revision-bound EX-03 capability');
    }
    return capability;
}

function createProviderPlanFromUserMessage(userMessage: string): ProviderPlanCall[] {
    const capability = getBassProcessingCopyCapability(userMessage);
    return capability.exactPlan.map((entry) => {
        const { layerId, startBeat, endBeat, blend, fadeInBeats, fadeOutBeats } = entry;
        return {
            name: 'addAdjustmentRegion',
            arguments: { layerId, startBeat, endBeat, blend, fadeInBeats, fadeOutBeats },
        };
    });
}

function getProtectedTargetIdsFromUserMessage(userMessage: string): string[] {
    return getBassProcessingCopyCapability(userMessage).protectedObjectIds;
}

function getHostedUserMessage(body: string): string {
    const request: unknown = JSON.parse(body);
    if (!isRecord(request) || !Array.isArray(request.messages)) {
        throw new TypeError('Expected hosted provider messages');
    }
    const messages: unknown[] = request.messages;
    const userMessage = messages.find(
        (message) => isRecord(message) && message.role === 'user' && typeof message.content === 'string'
    );
    if (!isRecord(userMessage) || typeof userMessage.content !== 'string') {
        throw new TypeError('Expected hosted provider user message');
    }
    return userMessage.content;
}

function getApplicationToolReceipts(userMessage: string): unknown[] {
    const evidence = getProviderSection(userMessage, 'relevant_evidence');
    if (!Array.isArray(evidence.receipts)) {
        throw new TypeError('Expected serialized application tool receipts in provider request');
    }
    const receiptSummary = evidence.receipts.find((receipt) => {
        if (!isRecord(receipt) || receipt.id !== 'application-tool-loop' || !isRecord(receipt.summary)) {
            return false;
        }
        return receipt.summary.truncated === false && typeof receipt.summary.value === 'string';
    });
    if (!isRecord(receiptSummary) || !isRecord(receiptSummary.summary)) {
        throw new TypeError('Expected application tool receipt context in provider request');
    }
    const summary = receiptSummary.summary;
    if (summary.truncated !== false || typeof summary.value !== 'string') {
        throw new TypeError('Expected complete application tool receipt context in provider request');
    }
    const lines = summary.value.split('\n');
    const payload = lines[lines.length - 1];
    if (!payload) {
        throw new TypeError('Expected serialized application tool receipt payload');
    }
    const parsed: unknown = JSON.parse(payload);
    if (!isRecord(parsed) || !Array.isArray(parsed.receipts)) {
        throw new TypeError('Expected serialized application tool receipt list');
    }
    return parsed.receipts;
}

function getExpectedCatalogCommandNames(finalCalls: readonly ProviderPlanCall[]): string[] {
    const domainNames = finalCalls.flatMap((call) => {
        if (call.name === 'selectWorkflowCapability') {
            return [];
        }
        if (call.name !== 'command.batch.propose') {
            return [call.name];
        }
        const commands = call.arguments.commands;
        return Array.isArray(commands)
            ? commands.flatMap((command) =>
                  isRecord(command) && typeof command.name === 'string' ? [command.name] : []
              )
            : [];
    });
    return [...new Set(domainNames)];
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

function assertDiscoveredCommandSchemas(receipts: readonly unknown[], finalCalls: readonly ProviderPlanCall[]): void {
    const discoveryReceipt = receipts.find(
        (receipt) => isRecord(receipt) && receipt.toolName === 'agent.catalog.discover'
    );
    if (
        !isRecord(discoveryReceipt) ||
        discoveryReceipt.status !== 'success' ||
        discoveryReceipt.turn !== 1 ||
        !isRecord(discoveryReceipt.data) ||
        discoveryReceipt.data.schema !== 'sourdaw.agent-tool-catalog' ||
        discoveryReceipt.data.schemaVersion !== 1 ||
        discoveryReceipt.data.category !== 'command' ||
        discoveryReceipt.data.truncated !== false ||
        !Array.isArray(discoveryReceipt.data.items)
    ) {
        throw new TypeError('Expected a successful complete command catalog discovery receipt');
    }
    const disclosedNames = new Set<string>();
    for (const item of discoveryReceipt.data.items) {
        if (
            isRecord(item) &&
            isRecord(item.function) &&
            typeof item.function.name === 'string' &&
            isRecord(item.function.parameters)
        ) {
            disclosedNames.add(item.function.name);
        }
    }
    for (const name of getExpectedCatalogCommandNames(finalCalls)) {
        if (!disclosedNames.has(name)) {
            throw new TypeError(`Expected disclosed command schema for ${name}`);
        }
    }
}

function getBassProcessingCopyTargetRanges(
    plan: readonly ProviderPlanCall[]
): Array<{ startBeat: number; endBeat: number }> {
    const sourceSection = markerStore.value?.sections.find((section) => section.id === 'section-chorus-one');
    const targetSection = markerStore.value?.sections.find((section) => section.id === 'section-chorus-two');
    if (!sourceSection || !targetSection) {
        throw new TypeError('Expected exact EX-03 source and target sections');
    }
    const projectedRegionsByLayerId = new Map(
        (adjustmentLayerStore.value?.layers ?? []).map((layer) => [
            layer.id,
            layer.regions.map((region) => ({ ...region })),
        ])
    );
    const ranges: Array<{ startBeat: number; endBeat: number }> = [];
    for (const [index, call] of plan.entries()) {
        const layerId = call.arguments.layerId;
        const startBeat = call.arguments.startBeat;
        const endBeat = call.arguments.endBeat;
        const blend = call.arguments.blend;
        const fadeInBeats = call.arguments.fadeInBeats;
        const fadeOutBeats = call.arguments.fadeOutBeats;
        if (
            typeof layerId !== 'string' ||
            typeof startBeat !== 'number' ||
            typeof endBeat !== 'number' ||
            typeof blend !== 'number' ||
            typeof fadeInBeats !== 'number' ||
            typeof fadeOutBeats !== 'number'
        ) {
            throw new TypeError('Expected complete EX-03 scope plan entry');
        }
        const projectedRegions = projectedRegionsByLayerId.get(layerId);
        if (!projectedRegions) {
            throw new TypeError(`Expected EX-03 adjustment layer ${layerId}`);
        }
        const beatValues = [
            startBeat,
            endBeat,
            fadeInBeats,
            fadeOutBeats,
            sourceSection.startBeat,
            sourceSection.endBeat,
            targetSection.startBeat,
            targetSection.endBeat,
            ...projectedRegions.flatMap((region) => [
                region.startBeat,
                region.endBeat,
                region.fadeInBeats,
                region.fadeOutBeats,
            ]),
        ];
        ranges.push({ startBeat: Math.min(...beatValues), endBeat: Math.max(...beatValues) });
        projectedRegionsByLayerId.set(layerId, [
            ...projectedRegions,
            {
                id: `fixture-region-${String(index)}`,
                startBeat,
                endBeat,
                blend,
                fadeInBeats,
                fadeOutBeats,
            },
        ]);
    }
    return ranges;
}

function getBassProcessingCopyTargetIds(plan: readonly ProviderPlanCall[]): string[] {
    const layersById = new Map((adjustmentLayerStore.value?.layers ?? []).map((layer) => [layer.id, layer]));
    const targetIds = new Set<string>();
    for (const call of plan) {
        const layerId = call.arguments.layerId;
        if (typeof layerId !== 'string') {
            throw new TypeError('Expected EX-03 adjustment layer target');
        }
        const layer = layersById.get(layerId);
        if (!layer) {
            throw new TypeError(`Expected EX-03 adjustment layer ${layerId}`);
        }
        targetIds.add(layerId);
        for (const trackId of layer.affectedTrackIds) {
            targetIds.add(trackId);
        }
    }
    return [...targetIds];
}

function asCommandBatchProposal(
    plan: readonly ProviderPlanCall[],
    protectedTargetIds: readonly string[],
    scopePlan: readonly ProviderPlanCall[]
): ProviderPlanCall[] {
    const targetIds = getBassProcessingCopyTargetIds(scopePlan);
    const targetRanges = getBassProcessingCopyTargetRanges(scopePlan);
    return [
        {
            name: 'command.batch.propose',
            arguments: {
                commands: plan.map((call) => ({ name: call.name, arguments: call.arguments })),
                plan: {
                    semantic: { classification: 'simple', uncertainty: [] },
                    objective: 'Copy the exact Chorus One bass-processing regions into Chorus Two.',
                    constraints: ['Preserve Chorus Two distortion automation and every protected project object.'],
                    scope: {
                        targetIds,
                        targetRanges,
                        protectedTargetIds: [...protectedTargetIds],
                        protectedRanges: [],
                    },
                    capabilityIds: [...new Set(plan.map((call) => call.name))],
                    assetIds: [],
                    alternatives: [],
                    validationStrategy: ['Validate the revision-bound source regions and exact target ranges.'],
                    stoppingConditions: ['Stop before mutation if any target or protected object conflicts.'],
                },
            },
        },
    ];
}

function createFinalProviderCalls(userMessage: string): ProviderPlanCall[] {
    const scopePlan = runtimeMocks.providerPlanFactory.value(userMessage);
    const plan = runtimeMocks.transformPlan.value(scopePlan);
    return withWorkflowCapabilitySelection(
        'bass-processing-copy',
        asCommandBatchProposal(plan, runtimeMocks.protectedTargetIdsFactory.value(userMessage), scopePlan)
    );
}

function catalogDiscoveryPlan(finalCalls: readonly ProviderPlanCall[]): ProviderPlanCall[] {
    return [
        {
            name: 'agent.catalog.discover',
            arguments: { category: 'command', names: getExpectedCatalogCommandNames(finalCalls) },
        },
    ];
}

function createTurnTrackedWebLlmResponder(
    onCorrection?: (message: string) => void
): (systemPrompt: string, userMessage: string) => Promise<string> {
    let turn = 0;
    return (_systemPrompt, userMessage) => {
        turn += 1;
        if (turn > 2 && onCorrection) {
            onCorrection(userMessage);
            return Promise.resolve(
                JSON.stringify([
                    {
                        name: 'command.batch.decline',
                        arguments: {
                            kind: 'clarify',
                            reason: 'The submitted copy plan was rejected.',
                            questions: ['How should the copy be revised?'],
                        },
                    },
                ])
            );
        }
        if (turn > 2) {
            throw new Error('Expected exactly two WebLLM provider turns');
        }
        if (turn === 1) {
            return Promise.resolve(
                JSON.stringify(
                    catalogDiscoveryPlan(
                        withWorkflowCapabilitySelection(
                            'bass-processing-copy',
                            asCommandBatchProposal(providerPlan, DEFAULT_PROTECTED_TARGET_IDS, providerPlan)
                        )
                    )
                )
            );
        }
        const finalCalls = createFinalProviderCalls(userMessage);
        assertDiscoveredCommandSchemas(getApplicationToolReceipts(userMessage), finalCalls);
        return Promise.resolve(JSON.stringify(finalCalls));
    };
}

function toolCallsResponse(calls: readonly ProviderPlanCall[]): Response {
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

function createTurnTrackedHostedResponder(): (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch> {
    let turn = 0;
    return (_input, init) => {
        if (typeof init?.body !== 'string') {
            throw new TypeError('Expected hosted provider request body');
        }
        turn += 1;
        if (turn > 2) {
            throw new Error('Expected exactly two hosted provider turns');
        }
        const userMessage = getHostedUserMessage(init.body);
        if (turn === 1) {
            return Promise.resolve(
                toolCallsResponse(
                    catalogDiscoveryPlan(
                        withWorkflowCapabilitySelection(
                            'bass-processing-copy',
                            asCommandBatchProposal(providerPlan, DEFAULT_PROTECTED_TARGET_IDS, providerPlan)
                        )
                    )
                )
            );
        }
        const finalCalls = createFinalProviderCalls(userMessage);
        assertDiscoveredCommandSchemas(getReplayedToolReceipts(init.body), finalCalls);
        return Promise.resolve(toolCallsResponse(finalCalls));
    };
}

function useHostedFixture(): void {
    runtimeMocks.backend.value = 'cloud';
    runtimeMocks.fetch.mockImplementation(createTurnTrackedHostedResponder());
}

function getProviderVisibleRegionPlan(
    actions: NonNullable<ReturnType<typeof getPendingActionConfirmation>>['actions'] | undefined
) {
    return (actions ?? []).flatMap((action) => {
        if (action.type !== 'addAdjustmentRegion') {
            return [];
        }
        return [
            {
                layerId: action.payload.layerId,
                startBeat: action.payload.startBeat,
                endBeat: action.payload.endBeat,
                blend: action.payload.blend,
                fadeInBeats: action.payload.fadeInBeats,
                fadeOutBeats: action.payload.fadeOutBeats,
            },
        ];
    });
}

function createTrack(id: string, name: string): Track {
    return {
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ffffff',
        clips: [],
        devices: [],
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

function renameBassTrack(name: string): void {
    const trackState = trackStore.value;
    if (!trackState) {
        throw new TypeError('Expected track state');
    }
    trackStore.set({
        ...trackState,
        tracks: trackState.tracks.map((track) => (track.id === 'track-bass' ? { ...track, name } : track)),
    });
}

/** Adds a track and one reverb layer on it, `layer-<trackId>`, with one region over the given beats. */
function addLayerOnNewTrack(trackId: string, name: string, startBeat: number, endBeat: number): void {
    const trackState = trackStore.value;
    const layerState = adjustmentLayerStore.value;
    if (!trackState || !layerState) {
        throw new TypeError('Expected project state');
    }
    trackStore.set({ ...trackState, tracks: [...trackState.tracks, createTrack(trackId, name)] });
    adjustmentLayerStore.set({
        layers: [
            ...layerState.layers,
            createLayer({
                id: `layer-${trackId}`,
                name: `Layer ${trackId}`,
                effectType: 'reverb',
                affectedTrackIds: [trackId],
                region: {
                    id: `region-${trackId}`,
                    startBeat,
                    endBeat,
                    blend: 1,
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                },
            }),
        ],
    });
}

function createLayer(input: {
    id: string;
    name: string;
    effectType: AdjustmentLayer['effectType'];
    affectedTrackIds: string[];
    region: AdjustmentLayer['regions'][number];
    mix?: number;
}): AdjustmentLayer {
    return {
        id: input.id,
        name: input.name,
        effectType: input.effectType,
        parameters: [],
        affectedTrackIds: input.affectedTrackIds,
        insertionIndex: 0,
        regions: [input.region],
        enabled: true,
        mix: input.mix ?? 1,
        color: '#ffffff',
    };
}

function getConfirmationId(): string {
    return (
        chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)?.pendingActionConfirmationId ??
        ''
    );
}

describe('bass-processing section copy workflow', () => {
    beforeEach(async () => {
        configureAiWorkflowCommandPreflightFixture();
        vi.clearAllMocks();
        vi.spyOn(readAudioEngine(), 'applyAdjustmentLayerTick').mockImplementation(() => undefined);
        vi.spyOn(readAudioEngine(), 'resetAdjustmentLayers').mockImplementation(() => undefined);
        runtimeMocks.backend.value = 'webllm';
        runtimeMocks.transformPlan.value = (plan) => plan;
        runtimeMocks.providerPlanFactory.value = createProviderPlanFromUserMessage;
        runtimeMocks.protectedTargetIdsFactory.value = getProtectedTargetIdsFromUserMessage;
        runtimeMocks.generateWebLlmCompletion.mockImplementation(createTurnTrackedWebLlmResponder());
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
        resetCrdtProjectAuthority('bass-processing copy workflow test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        clearAiHistory();
        clearPendingActionConfirmations();
        setArrangementEventBus({ emit: () => Promise.resolve() });
        setNotificationEventBus({ emit: () => Promise.resolve(), on: () => () => undefined });
        configureRuntimeGraphProjectRevisionValidator(
            (expectedProjectRevision) => captureProjectRevision() === expectedProjectRevision
        );
        configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });

        const bass = createTrack('track-bass', 'Bass');
        bass.devices = [
            {
                id: 'device-bass-distortion',
                type: 'builtin-distortion',
                name: 'Bass Distortion',
                bypassed: false,
                parameterValues: { 'dist-drive': 0.4 },
            },
        ];
        const leadVocal = createTrack('track-lead-vocal', 'Lead Vocal');
        trackStore.set({ tracks: [bass, leadVocal], selectedTrackId: null, ghostClips: [] });
        markerStore.set({
            markers: [],
            sections: [
                { id: 'section-verse-one', name: 'Verse One', startBeat: 0, endBeat: 16, color: '#ffffff' },
                { id: 'section-chorus-one', name: 'Chorus One', startBeat: 16, endBeat: 32, color: '#ffffff' },
                { id: 'section-verse-two', name: 'Verse Two', startBeat: 32, endBeat: 48, color: '#ffffff' },
                { id: 'section-chorus-two', name: 'Chorus Two', startBeat: 48, endBeat: 64, color: '#ffffff' },
            ],
        });
        adjustmentLayerStore.set({
            layers: [
                createLayer({
                    id: 'layer-bass-eq',
                    name: 'Bass Chorus EQ',
                    effectType: 'eq',
                    affectedTrackIds: ['track-bass'],
                    mix: 0.8,
                    region: {
                        id: 'region-bass-eq-chorus-one',
                        startBeat: 16,
                        endBeat: 32,
                        blend: 0.75,
                        fadeInBeats: 0.5,
                        fadeOutBeats: 0.25,
                    },
                }),
                createLayer({
                    id: 'layer-bass-compressor',
                    name: 'Bass Chorus Compression',
                    effectType: 'compressor',
                    affectedTrackIds: ['track-bass'],
                    region: {
                        id: 'region-bass-compressor-chorus-one',
                        startBeat: 16,
                        endBeat: 32,
                        blend: 1,
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                    },
                }),
                createLayer({
                    id: 'layer-vocal-reverb',
                    name: 'Lead Vocal Chorus Reverb',
                    effectType: 'reverb',
                    affectedTrackIds: ['track-lead-vocal'],
                    region: {
                        id: 'region-vocal-reverb-chorus-one',
                        startBeat: 16,
                        endBeat: 32,
                        blend: 1,
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                    },
                }),
            ],
        });
        automationStore.set({
            lanes: [
                {
                    id: 'auto-bass-distortion-drive',
                    trackId: 'track-bass',
                    parameterId: 'device-bass-distortion:dist-drive',
                    parameterName: 'Bass Distortion Drive',
                    points: [
                        { beat: 48, value: 0.4, curve: 'linear', tension: 0 },
                        { beat: 56, value: 0.85, curve: 'linear', tension: 0 },
                        { beat: 64, value: 0.4, curve: 'linear', tension: 0 },
                    ],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0,
                    maxValue: 1,
                },
            ],
        });
        transportStore.set({ ...defaultTransportState });
        flushAutomergeStorageWrites();
        setNotificationEventBus({ emit: () => Promise.resolve(), on: () => () => undefined });
        chatStore.set({ messages: [], isGenerating: false, enableReasoning: true, chatMode: 'prompt' });
    });

    afterEach(async () => {
        setNotificationEventBus({ emit: () => Promise.resolve(), on: () => () => undefined });
        resetAiWorkflowCommandPreflightFixture();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        clearAiHistory();
        clearPendingActionConfirmations();
        adjustmentLayerStore.set({ layers: [] });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        markerStore.set({ markers: [], sections: [] });
        automationStore.set({ lanes: [] });
        transportStore.set({ ...defaultTransportState });
        configureAutomergeStoragePort(null);
        await cloudSession.clear();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        removeCrdtDoc('root');
    });

    it('routes a semantic paraphrase to the bass-processing copy capability', async () => {
        await sendChatMessage(PARAPHRASE);
        expect(getConfirmationId()).not.toBe('');
    });

    it('copies the exact bass processing through confirmation, receipt, runtime scheduling, undo, and redo', async () => {
        const originalLayerState = structuredClone(adjustmentLayerStore.value);
        const originalDistortionAutomation = structuredClone(automationStore.value?.lanes ?? []);

        await sendChatMessage(PROMPT);

        expect(runtimeMocks.generateWebLlmCompletion).toHaveBeenCalledTimes(2);
        const confirmationId = getConfirmationId();
        expect(confirmationId).not.toBe('');
        const confirmation = getPendingActionConfirmation(confirmationId);
        expect(confirmation?.actions.map((action) => action.type)).toEqual([
            'addAdjustmentRegion',
            'addAdjustmentRegion',
        ]);
        const regionActions = confirmation?.actions.filter((action) => action.type === 'addAdjustmentRegion') ?? [];
        expect(regionActions).toHaveLength(2);
        expect(regionActions.map((action) => action.payload)).toEqual([
            expect.objectContaining({
                ...providerPlan[0].arguments,
                sourceRegionId: 'region-bass-eq-chorus-one',
                sourceSection: {
                    id: 'section-chorus-one',
                    name: 'Chorus One',
                    startBeat: 16,
                    endBeat: 32,
                },
                targetSection: {
                    id: 'section-chorus-two',
                    name: 'Chorus Two',
                    startBeat: 48,
                    endBeat: 64,
                },
                expectedTracks: [{ trackId: 'track-bass', trackName: 'Bass', frozen: false }],
            }),
            expect.objectContaining({
                ...providerPlan[1].arguments,
                sourceRegionId: 'region-bass-compressor-chorus-one',
                expectedTracks: [{ trackId: 'track-bass', trackName: 'Bass', frozen: false }],
            }),
        ]);
        expect(regionActions[0]?.payload.regionId).toMatch(/^adjr-/u);
        expect(regionActions[1]?.payload.regionId).toMatch(/^adjr-/u);
        expect(new Set(regionActions.map((action) => action.payload.regionId)).size).toBe(2);
        expect(confirmation?.actionLabels).toEqual([
            expect.stringContaining('Copy eq layer "Bass Chorus EQ" on "Bass" from "Chorus One"'),
            expect.stringContaining('Copy compressor layer "Bass Chorus Compression" on "Bass" from "Chorus One"'),
        ]);
        expect(confirmation?.approvalSnapshot.actionLabels).toEqual(confirmation?.actionLabels);
        expect(confirmation?.risk).toEqual({
            level: 'broad-reversible',
            reason: 'The resolved operation is broader than its bounded default.',
        });
        expect(confirmation?.protectedUnchanged).toEqual(
            expect.arrayContaining([
                { id: 'track-lead-vocal', name: 'Lead Vocal' },
                { id: 'layer-vocal-reverb', name: 'Lead Vocal Chorus Reverb' },
                {
                    id: 'auto-bass-distortion-drive',
                    name: 'Bass Distortion Drive: 48→0.4 (linear), 56→0.85 (linear), 64→0.4 (linear)',
                },
            ])
        );
        expect(confirmation?.affectedIds).toEqual([
            'layer-bass-eq',
            regionActions[0]?.payload.regionId,
            'section-chorus-two',
            'track-bass',
            'layer-bass-compressor',
            regionActions[1]?.payload.regionId,
        ]);
        expect(automationStore.value?.lanes).toEqual(originalDistortionAutomation);

        const webUserMessage = runtimeMocks.generateWebLlmCompletion.mock.calls[0]?.[1];
        expect(typeof webUserMessage).toBe('string');
        const providerContext = getProviderContext(webUserMessage ?? '');
        expect(providerContext.bassProcessingCopyCapability).toMatchObject({
            schemaVersion: 1,
            actionType: 'addAdjustmentRegion',
            sourceSection: { id: 'section-chorus-one', startBeat: 16, endBeat: 32 },
            targetSection: { id: 'section-chorus-two', startBeat: 48, endBeat: 64 },
            exactPlan: providerPlan.map((call) => call.arguments),
        });
        const capability = providerContext.bassProcessingCopyCapability;
        if (!isRecord(capability) || !Array.isArray(capability.protectedObjectIds)) {
            throw new TypeError('Expected protected EX-03 capability IDs');
        }
        const protectedObjectIds: unknown[] = capability.protectedObjectIds;
        expect(protectedObjectIds).toEqual(
            expect.arrayContaining(['track-lead-vocal', 'layer-vocal-reverb', 'auto-bass-distortion-drive'])
        );

        await confirmPendingChatActions({ confirmationId });

        const committedLayers = adjustmentLayerStore.value?.layers ?? [];
        const eqRegions = committedLayers.find((layer) => layer.id === 'layer-bass-eq')?.regions ?? [];
        const compressorRegions = committedLayers.find((layer) => layer.id === 'layer-bass-compressor')?.regions ?? [];
        expect(eqRegions).toEqual([
            originalLayerState?.layers[0]?.regions[0],
            {
                id: regionActions[0]?.payload.regionId,
                startBeat: 48,
                endBeat: 64,
                blend: 0.75,
                fadeInBeats: 0.5,
                fadeOutBeats: 0.25,
            },
        ]);
        expect(compressorRegions).toEqual([
            originalLayerState?.layers[1]?.regions[0],
            {
                id: regionActions[1]?.payload.regionId,
                startBeat: 48,
                endBeat: 64,
                blend: 1,
                fadeInBeats: 0,
                fadeOutBeats: 0,
            },
        ]);
        expect(committedLayers.find((layer) => layer.id === 'layer-vocal-reverb')).toEqual(
            originalLayerState?.layers[2]
        );
        expect(automationStore.value?.lanes).toEqual(originalDistortionAutomation);
        expect(scheduleAdjustmentLayers(56)).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ layerId: 'layer-bass-eq', trackId: 'track-bass', effectType: 'eq' }),
                expect.objectContaining({
                    layerId: 'layer-bass-compressor',
                    trackId: 'track-bass',
                    effectType: 'compressor',
                }),
            ])
        );
        expect(getPendingActionConfirmation(confirmationId)).toMatchObject({
            status: 'executed',
            executionMode: 'atomic',
            executedActions: [
                expect.objectContaining({ actionType: 'addAdjustmentRegion', outcome: 'committed' }),
                expect.objectContaining({ actionType: 'addAdjustmentRegion', outcome: 'committed' }),
            ],
        });
        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmationId
        );
        expect(receipt?.content).toContain('Protected unchanged:');
        expect(receipt?.content).toContain('Bass Distortion Drive: 48→0.4 (linear), 56→0.85 (linear), 64→0.4 (linear)');
        expect(receipt?.content).not.toContain('Affected IDs:');
        expect(receipt?.content).not.toContain('auto-bass-distortion-drive');
        expect(receipt?.content).not.toContain(regionActions[0]?.payload.regionId);
        expect(receipt?.content).not.toContain(regionActions[1]?.payload.regionId);
        expect(getPendingActionConfirmation(confirmationId)?.executedActions.map((e) => e.affectedIds)).toEqual([
            expect.arrayContaining(['layer-bass-eq', regionActions[0]?.payload.regionId]),
            expect.arrayContaining(['layer-bass-compressor', regionActions[1]?.payload.regionId]),
        ]);
        expect(undoStore.value?.past).toHaveLength(2);

        await undo();
        expect(adjustmentLayerStore.value).toEqual(originalLayerState);
        expect(automationStore.value?.lanes).toEqual(originalDistortionAutomation);

        await redo();
        expect(
            adjustmentLayerStore.value?.layers.flatMap((layer) =>
                layer.regions.filter((region) => region.startBeat === 48 && region.endBeat === 64)
            )
        ).toEqual([
            expect.objectContaining({ id: regionActions[0]?.payload.regionId }),
            expect.objectContaining({ id: regionActions[1]?.payload.regionId }),
        ]);
        expect(automationStore.value?.lanes).toEqual(originalDistortionAutomation);
    });

    it('normalizes the hosted provider plan from the same revision-bound capability', async () => {
        runtimeMocks.transformPlan.value = (plan) => [...plan].reverse();
        useHostedFixture();

        await sendChatMessage(PROMPT);

        expect(runtimeMocks.fetch).toHaveBeenCalledTimes(2);
        const confirmation = getPendingActionConfirmation(getConfirmationId());
        expect(confirmation?.actions.map((action) => action.type)).toEqual([
            'addAdjustmentRegion',
            'addAdjustmentRegion',
        ]);
        expect(getProviderVisibleRegionPlan(confirmation?.actions)).toEqual(providerPlan.map((call) => call.arguments));
    });

    it('protects canonical kick aliases that contain the word bass', async () => {
        const trackState = trackStore.value;
        const layerState = adjustmentLayerStore.value;
        if (!trackState || !layerState) {
            throw new TypeError('Expected project state');
        }
        trackStore.set({
            ...trackState,
            tracks: [...trackState.tracks, createTrack('track-bass-drum', 'Bass Drum')],
        });
        adjustmentLayerStore.set({
            layers: [
                ...layerState.layers,
                createLayer({
                    id: 'layer-bass-drum-eq',
                    name: 'Bass Drum Chorus EQ',
                    effectType: 'eq',
                    affectedTrackIds: ['track-bass-drum'],
                    region: {
                        id: 'region-bass-drum-eq-chorus-one',
                        startBeat: 16,
                        endBeat: 32,
                        blend: 0.9,
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                    },
                }),
            ],
        });

        await sendChatMessage(PROMPT);

        const confirmation = getPendingActionConfirmation(getConfirmationId());
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'addAdjustmentRegion' ? [action.payload.layerId] : []
            )
        ).toEqual(['layer-bass-eq', 'layer-bass-compressor']);
        expect(confirmation?.protectedUnchanged).toEqual(
            expect.arrayContaining([
                { id: 'track-bass-drum', name: 'Bass Drum' },
                { id: 'layer-bass-drum-eq', name: 'Bass Drum Chorus EQ' },
            ])
        );
    });

    it('refuses the scope when a layer on a Chorus One section touches a track whose role is unknown', async () => {
        const trackState = trackStore.value;
        const layerState = adjustmentLayerStore.value;
        if (!trackState || !layerState) {
            throw new TypeError('Expected project state');
        }
        trackStore.set({ ...trackState, tracks: [...trackState.tracks, createTrack('track-bass-fx', 'Bass FX')] });
        adjustmentLayerStore.set({
            layers: [
                ...layerState.layers,
                createLayer({
                    id: 'layer-bass-fx-reverb',
                    name: 'Bass FX Chorus Reverb',
                    effectType: 'reverb',
                    affectedTrackIds: ['track-bass-fx'],
                    region: {
                        id: 'region-bass-fx-chorus-one',
                        startBeat: 16,
                        endBeat: 32,
                        blend: 1,
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                    },
                }),
            ],
        });

        expect(getBassProcessingCopyPromptScope(getProjectContext(), 'revision-test')).toEqual({
            status: 'invalid',
            reason: 'EX-03 track role is ambiguous: track-bass-fx',
        });
        await sendChatMessage(PROMPT);
        expect(getConfirmationId()).toBe('');
    });

    it('refuses the scope for an unplaced bass track whose layer sits only on Chorus Two', async () => {
        addLayerOnNewTrack('track-bass-fx', 'Bass FX', 48, 64);

        expect(getBassProcessingCopyPromptScope(getProjectContext(), 'revision-test')).toEqual({
            status: 'invalid',
            reason: 'EX-03 track role is ambiguous: track-bass-fx',
        });
    });

    it('protects a Violin track and its Chorus One layer instead of refusing, as for any non-bass track', async () => {
        addLayerOnNewTrack('track-violin', 'Violin', 16, 32);

        const scope = getBassProcessingCopyPromptScope(getProjectContext(), 'revision-test');
        expect(scope.status).toBe('request');
        await sendChatMessage(PROMPT);

        const confirmation = getPendingActionConfirmation(getConfirmationId());
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'addAdjustmentRegion' ? [action.payload.layerId] : []
            )
        ).toEqual(['layer-bass-eq', 'layer-bass-compressor']);
        expect(confirmation?.protectedUnchanged).toEqual(
            expect.arrayContaining([
                { id: 'track-violin', name: 'Violin' },
                { id: 'layer-track-violin', name: 'Layer track-violin' },
            ])
        );
    });

    it('protects the Chorus One layer of a Bass Strings track, an orchestral part, instead of copying it', async () => {
        addLayerOnNewTrack('track-bass-strings', 'Bass Strings', 16, 32);

        await sendChatMessage(PROMPT);

        const confirmation = getPendingActionConfirmation(getConfirmationId());
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'addAdjustmentRegion' ? [action.payload.layerId] : []
            )
        ).toEqual(['layer-bass-eq', 'layer-bass-compressor']);
        expect(confirmation?.protectedUnchanged).toEqual(
            expect.arrayContaining([{ id: 'layer-track-bass-strings', name: 'Layer track-bass-strings' }])
        );
    });

    it('targets a bass named String Bass, which a strings word must not turn into an unknown role', async () => {
        renameBassTrack('String Bass');

        await sendChatMessage(PROMPT);

        const confirmation = getPendingActionConfirmation(getConfirmationId());
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'addAdjustmentRegion' ? [action.payload.layerId] : []
            )
        ).toEqual(['layer-bass-eq', 'layer-bass-compressor']);
    });

    it('targets a bass the user set to bass in the inspector although its name does not say bass', async () => {
        renameBassTrack('Low End');
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            productionBrief: {
                ...structuredClone(defaultProjectStoreState.productionBrief),
                trackRoles: [{ id: 'role-track-bass', trackId: 'track-bass', role: 'bass', createdAt: 0 }],
            },
        });

        try {
            await sendChatMessage(PROMPT);

            const confirmation = getPendingActionConfirmation(getConfirmationId());
            expect(
                confirmation?.actions.flatMap((action) =>
                    action.type === 'addAdjustmentRegion' ? [action.payload.layerId] : []
                )
            ).toEqual(['layer-bass-eq', 'layer-bass-compressor']);
        } finally {
            projectStore.set(structuredClone(defaultProjectStoreState));
        }
    });

    it('copies multiple source regions from one layer as one atomic batch', async () => {
        const state = adjustmentLayerStore.value;
        if (!state) {
            throw new TypeError('Expected layer state');
        }
        adjustmentLayerStore.set({
            layers: state.layers.map((layer) => {
                if (layer.id !== 'layer-bass-eq') {
                    return layer;
                }
                return {
                    ...layer,
                    regions: [
                        {
                            id: 'region-bass-eq-chorus-one-a',
                            startBeat: 16,
                            endBeat: 24,
                            blend: 0.75,
                            fadeInBeats: 0.5,
                            fadeOutBeats: 0,
                        },
                        {
                            id: 'region-bass-eq-chorus-one-b',
                            startBeat: 24,
                            endBeat: 32,
                            blend: 0.6,
                            fadeInBeats: 0,
                            fadeOutBeats: 0.25,
                        },
                        {
                            id: 'region-bass-eq-after-target',
                            startBeat: 80,
                            endBeat: 88,
                            blend: 0.4,
                            fadeInBeats: 0.25,
                            fadeOutBeats: 0.25,
                        },
                    ],
                };
            }),
        });
        const originalState = structuredClone(adjustmentLayerStore.value);

        await sendChatMessage(PROMPT);

        const confirmationId = getConfirmationId();
        const confirmation = getPendingActionConfirmation(confirmationId);
        const eqActions =
            confirmation?.actions.filter(
                (action) => action.type === 'addAdjustmentRegion' && action.payload.layerId === 'layer-bass-eq'
            ) ?? [];
        expect(eqActions).toHaveLength(2);

        const result = await confirmPendingChatActions({ confirmationId });

        expect(result.status).toBe('executed');
        expect(
            adjustmentLayerStore.value?.layers
                .find((layer) => layer.id === 'layer-bass-eq')
                ?.regions.filter((region) => region.startBeat >= 48 && region.endBeat <= 64)
                .map(({ startBeat, endBeat, blend, fadeInBeats, fadeOutBeats }) => ({
                    startBeat,
                    endBeat,
                    blend,
                    fadeInBeats,
                    fadeOutBeats,
                }))
        ).toEqual([
            { startBeat: 48, endBeat: 56, blend: 0.75, fadeInBeats: 0.5, fadeOutBeats: 0 },
            { startBeat: 56, endBeat: 64, blend: 0.6, fadeInBeats: 0, fadeOutBeats: 0.25 },
        ]);
        expect(
            adjustmentLayerStore.value?.layers
                .find((layer) => layer.id === 'layer-bass-eq')
                ?.regions.find((region) => region.id === 'region-bass-eq-after-target')
        ).toEqual(originalState?.layers.find((layer) => layer.id === 'layer-bass-eq')?.regions[2]);

        await undo();
        expect(adjustmentLayerStore.value).toEqual(originalState);
        await redo();
        expect(
            adjustmentLayerStore.value?.layers
                .find((layer) => layer.id === 'layer-bass-eq')
                ?.regions.filter((region) => region.startBeat >= 48 && region.endBeat <= 64)
        ).toHaveLength(2);
    });

    it.each([
        ['omits one layer', (plan: (typeof providerPlan)[number][]) => plan.slice(1)],
        ['duplicates one layer', (plan: (typeof providerPlan)[number][]) => [plan[0]!, plan[0]!]],
        [
            'enlarges the layer set',
            (plan: (typeof providerPlan)[number][]) => [
                ...plan,
                {
                    name: 'addAdjustmentRegion',
                    arguments: {
                        layerId: 'layer-vocal-reverb',
                        startBeat: 48,
                        endBeat: 64,
                        blend: 1,
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                    },
                },
            ],
        ],
        [
            'changes a copied value',
            (plan: (typeof providerPlan)[number][]) => [
                { ...plan[0]!, arguments: { ...plan[0]!.arguments, blend: 0.5 } },
                plan[1]!,
            ],
        ],
    ])('rejects a provider plan that %s', async (_label, transform) => {
        const originalLayers = structuredClone(adjustmentLayerStore.value);
        runtimeMocks.transformPlan.value = (plan) => transform(plan);
        const corrections: Record<string, unknown>[] = [];
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder((message) =>
                corrections.push(getProviderSection(message, 'validation_failures'))
            )
        );

        await sendChatMessage(PROMPT);

        expect(corrections).toEqual([
            expect.objectContaining({
                correction: expect.objectContaining({
                    kind: 'constraint',
                    command: expect.objectContaining({ name: '<batch>' }),
                    reason: 'Provider plan does not match the complete EX-03 processing copy',
                }),
            }),
        ]);
        expect(getConfirmationId()).toBe('');
        expect(adjustmentLayerStore.value).toEqual(originalLayers);
        expect(undoStore.value?.past).toEqual([]);
    });

    it.each([
        [
            'the bass track is frozen',
            () => {
                const state = trackStore.value;
                if (!state) {
                    throw new TypeError('Expected track state');
                }
                trackStore.set({
                    ...state,
                    tracks: state.tracks.map((track) =>
                        track.id === 'track-bass' ? { ...track, frozen: true } : track
                    ),
                });
            },
        ],
        [
            'a source region crosses the section boundary',
            () => {
                const state = adjustmentLayerStore.value;
                if (!state) {
                    throw new TypeError('Expected layer state');
                }
                adjustmentLayerStore.set({
                    layers: state.layers.map((layer) => {
                        if (layer.id !== 'layer-bass-eq') {
                            return layer;
                        }
                        return {
                            ...layer,
                            regions: layer.regions.map((region) => ({ ...region, startBeat: 15 })),
                        };
                    }),
                });
            },
        ],
        [
            'the target already contains processing on a copied layer',
            () => {
                const state = adjustmentLayerStore.value;
                if (!state) {
                    throw new TypeError('Expected layer state');
                }
                adjustmentLayerStore.set({
                    layers: state.layers.map((layer) => {
                        if (layer.id !== 'layer-bass-eq') {
                            return layer;
                        }
                        return {
                            ...layer,
                            regions: [
                                ...layer.regions,
                                {
                                    id: 'existing-target-region',
                                    startBeat: 48,
                                    endBeat: 64,
                                    blend: 1,
                                    fadeInBeats: 0,
                                    fadeOutBeats: 0,
                                },
                            ],
                        };
                    }),
                });
            },
        ],
        [
            'the protected distortion automation is missing',
            () => {
                automationStore.set({ lanes: [] });
            },
        ],
    ])('fails closed when %s', async (_label, mutateProject) => {
        mutateProject();
        runtimeMocks.providerPlanFactory.value = () => [...providerPlan];
        runtimeMocks.protectedTargetIdsFactory.value = () => [...DEFAULT_PROTECTED_TARGET_IDS];
        const originalLayers = structuredClone(adjustmentLayerStore.value);

        await sendChatMessage(PROMPT);

        expect(getConfirmationId()).toBe('');
        expect(adjustmentLayerStore.value).toEqual(originalLayers);
        expect(undoStore.value?.past).toEqual([]);
    });

    it('aborts a later handler conflict without a project, runtime, receipt, or history prefix', async () => {
        const originalLayers = structuredClone(adjustmentLayerStore.value);
        const originalAutomation = structuredClone(automationStore.value);
        await sendChatMessage(PROMPT);
        const confirmationId = getConfirmationId();
        const handlers = getArrangementHandlers();
        const baseHandler = handlers.addAdjustmentRegion;
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            addAdjustmentRegion: {
                ...baseHandler,
                execute: (action: Parameters<typeof baseHandler.execute>[0]) => {
                    if (action.payload.layerId === 'layer-bass-compressor') {
                        return { status: 'conflict' as const };
                    }
                    return baseHandler.execute(action);
                },
            },
        });

        const result = await confirmPendingChatActions({ confirmationId });

        expect(result.status).toBe('failed');
        expect(adjustmentLayerStore.value).toEqual(originalLayers);
        expect(automationStore.value).toEqual(originalAutomation);
        expect(scheduleAdjustmentLayers(56)).toEqual([]);
        expect(undoStore.value?.past).toEqual([]);
        const terminalMessage = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmationId
        );
        expect(terminalMessage?.content).not.toContain('Outcome: committed');
    });

    it('keeps grouped undo and redo atomic and retryable across collaborator conflicts', async () => {
        const originalLayers = structuredClone(adjustmentLayerStore.value);
        const originalAutomation = structuredClone(automationStore.value);
        await sendChatMessage(PROMPT);
        const confirmationId = getConfirmationId();
        await confirmPendingChatActions({ confirmationId });
        const committedLayers = structuredClone(adjustmentLayerStore.value);

        const current = adjustmentLayerStore.value;
        if (!current) {
            throw new TypeError('Expected committed layer state');
        }
        adjustmentLayerStore.set({
            layers: current.layers.map((layer) => {
                if (layer.id !== 'layer-bass-eq') {
                    return layer;
                }
                return {
                    ...layer,
                    regions: layer.regions.map((region) =>
                        region.startBeat === 48 ? { ...region, blend: 0.5 } : region
                    ),
                };
            }),
        });
        const collaboratorState = structuredClone(adjustmentLayerStore.value);
        const historyBeforeFailedUndo = structuredClone(undoStore.value);

        await undo();

        expect(adjustmentLayerStore.value).toEqual(collaboratorState);
        expect(undoStore.value).toEqual(historyBeforeFailedUndo);
        expect(automationStore.value).toEqual(originalAutomation);

        adjustmentLayerStore.set(structuredClone(committedLayers));
        await undo();
        expect(adjustmentLayerStore.value).toEqual(originalLayers);

        const trackState = trackStore.value;
        if (!trackState) {
            throw new TypeError('Expected track state');
        }
        trackStore.set({
            ...trackState,
            tracks: trackState.tracks.map((track) => (track.id === 'track-bass' ? { ...track, frozen: true } : track)),
        });
        const historyBeforeFailedRedo = structuredClone(undoStore.value);

        await redo();

        expect(adjustmentLayerStore.value).toEqual(originalLayers);
        expect(undoStore.value).toEqual(historyBeforeFailedRedo);

        const frozenState = trackStore.value;
        if (!frozenState) {
            throw new TypeError('Expected frozen track state');
        }
        trackStore.set({
            ...frozenState,
            tracks: frozenState.tracks.map((track) =>
                track.id === 'track-bass' ? { ...track, frozen: false } : track
            ),
        });
        await redo();
        expect(adjustmentLayerStore.value).toEqual(committedLayers);
        expect(automationStore.value).toEqual(originalAutomation);
    });
});
