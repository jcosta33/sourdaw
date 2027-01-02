import { change } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { type initializeTrackStripFromSnapshot } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    captureCommandTargetFingerprints,
    commandBatchPreflightPort,
    commandProjectRevisionPort,
    configureCommandBatchIdempotency,
    executeAppAction,
    parseVersionedCommandBatchEnvelope,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    captureProjectIdentity,
    captureProjectRevision,
    createCrdtDoc,
    DOC_PREFIX_ROOT,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { readPersistedAgentRunText } from '../../__tests__/readPersistedAgentRunText';
import { PENDING_ACTION_CONFIRMATION_RETENTION_POLICY } from '../../models/AgentRetentionPolicy';
import { MAX_COLLECTION_LENGTH } from '../../models/AgentRunPlanBounds';
import { cloudSession } from '../../repositories/cloudLlm/cloudSession';
import { createAgentRunLocalStorage } from '../../stores/agentRunLocalStorage';
import { agentRunStore, persistAgentRunState, readAgentRunState } from '../../stores/agentRunStore';
import { clearAiHistory } from '../../stores/aiActionHistoryStore';
import { chatStore, stopGenerating } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    getPendingActionConfirmation,
    pendingActionConfirmationStore,
    proposePendingActionConfirmation,
} from '../../stores/pendingActionConfirmationStore';
import { persistPromptActionConfirmation } from '../agentRequestOrchestration/persistPromptActionConfirmation';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { cancelPendingChatActions } from '../cancelPendingChatActions';
import { compileAgentActionExecution } from '../compileAgentActionExecution';
import { compileAgentRiskApproval } from '../compileAgentRiskApproval';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { getProjectContext } from '../getProjectContext';
import { reproposePendingChatActions } from '../reproposePendingChatActions';
import { sendChatMessage } from '../sendChatMessage';
import { preparedStemImportResources } from '../stemImport/registerPreparedStemImportResources';

import {
    configureAiWorkflowCommandPreflightFixture,
    resetAiWorkflowCommandPreflightFixture,
} from './aiWorkflowCommandPreflightFixture';
import { configuredLiteralMetricState } from './metricGoalWorkflowFixture';
import { withWorkflowCapabilitySelection } from './workflowCapabilitySelectionFixture';

import type { AppAction } from '#/utils/handlerContract';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

registerDeviceEnginePorts();
registerSupportingServicePorts();

const IMPORT_CONTROL_PROMPT =
    'Import stems, align them to project tempo, name and group them, classify likely instrument roles, and apply the published role-based gain and pan values.';
const IMPORT_CONTROL_PARAPHRASE =
    'Bring in the selected stems, tempo-align and organize them by instrument role, using the published role-based gain and pan values.';

const STEM_SOURCE_NAMES = [
    'Kick_120.wav',
    'Snare_120.wav',
    'Bass_DI_120.wav',
    'Guitar_L_120.wav',
    'Guitar_R_120.wav',
    'Lead_Vocal_120.wav',
] as const;
const REPLACEMENT_SOURCE_NAMES = ['Replacement_Kick_120.wav', 'Replacement_Snare_120.wav'] as const;

type ProviderCall = { name: string; arguments: Record<string, unknown> };

const mocks = vi.hoisted(() => {
    const backend: { value: 'cloud' | 'webllm' } = { value: 'webllm' };
    return {
        backend,
        analyzeAgentAuditionBuffer: vi.fn(),
        analyzeCurrentMix: vi.fn(() => ({ status: 'unavailable', reason: 'no-program-audio' })),
        summarizeFeatures: vi.fn(),
        stageDurableAsset:
            vi.fn<(file: File, name: string, leaseId: string) => Promise<{ hash: string; leaseId: string }>>(),
        commitDurablePromotionRecovery: vi.fn().mockResolvedValue({ status: 'committed' }),
        completeDurableCleanupRecovery: vi.fn().mockResolvedValue({ status: 'completed' }),
        completeDurablePromotionRecovery: vi.fn().mockResolvedValue({ status: 'completed' }),
        decodeAudioFile: vi.fn(),
        detectTempo: vi.fn<() => number | null>(() => 120),
        arrangementEventEmit: vi.fn(() => Promise.resolve()),
        executeBatchError: { value: null as Error | null },
        fetch: vi.fn<typeof fetch>(),
        generateWebLlmCompletion: vi.fn(),
        initializeTrackStripFromSnapshot: vi.fn<
            (
                ...args: Parameters<typeof initializeTrackStripFromSnapshot>
            ) => ReturnType<typeof initializeTrackStripFromSnapshot>
        >(() => ({
            acceptance: 'accepted',
            application: 'applied',
            correlation: { appRevision: 0, projectRevision: 'workflow-test-revision' },
            runtimeRevision: 1,
        })),
        pickFiles: vi.fn<() => Promise<File[] | null>>(),
        prepareDurableCleanupRecovery: vi.fn().mockResolvedValue({ status: 'prepared' }),
        prepareDurablePromotionRecovery: vi.fn().mockResolvedValue({ status: 'prepared' }),
        promoteDurableStagedAsset: vi.fn().mockResolvedValue({ status: 'promoted' }),
        reopenDurableAsset: vi.fn().mockResolvedValue({ status: 'opened' }),
        releasePreviewAudioBuffer: vi.fn(),
        removeTrackStrip: vi.fn(),
        setTrackGain: vi.fn(),
        setTrackMute: vi.fn(),
        setTrackOutput: vi.fn(),
        setTrackPan: vi.fn(),
        setTrackSoloGate: vi.fn(),
        transitionDurablePromotionRecoveryToCleanup: vi.fn().mockResolvedValue({ status: 'prepared' }),
    };
});

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const original = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...original,
        executeAppActionBatch: (...args: Parameters<typeof original.executeAppActionBatch>) => {
            if (mocks.executeBatchError.value) {
                return Promise.reject(mocks.executeBatchError.value);
            }
            return original.executeAppActionBatch(...args);
        },
        executeUserAppAction: vi.fn(),
        executeVersionedCommandBatch: (...args: Parameters<typeof original.executeVersionedCommandBatch>) => {
            if (mocks.executeBatchError.value) {
                return Promise.reject(mocks.executeBatchError.value);
            }
            return original.executeVersionedCommandBatch(...args);
        },
        executeVersionedCommandBatchEnvelope: (
            ...args: Parameters<typeof original.executeVersionedCommandBatchEnvelope>
        ) => {
            if (mocks.executeBatchError.value) {
                return Promise.reject(mocks.executeBatchError.value);
            }
            return original.executeVersionedCommandBatchEnvelope(...args);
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
    getBackendChain: () => [mocks.backend.value],
}));

vi.mock('../llmOrchestration/backendResolution/helpers', () => ({
    resolveBackend: () => mocks.backend.value,
}));

vi.mock('../../repositories/webLlm/generateWebLlmCompletion', () => ({
    generateWebLlmCompletion: mocks.generateWebLlmCompletion,
}));

vi.mock('../../repositories/webLlm/isWebLlmLoaded', () => ({
    isWebLlmLoaded: () => true,
}));

// An exhaustive factory has to cover every name this test's module graph imports, not
// only the ones the test drives. The mentor lesson generator binds `analyzeCurrentMix` while
// its module evaluates, so omitting it fails the whole file at import rather than at a call. The
// tool catalog reads the measurement metric ids while it evaluates, for the same reason.
vi.mock('#/modules/AudioAnalysis/useCases', () => ({
    analyzeAgentAuditionBuffer: mocks.analyzeAgentAuditionBuffer,
    analyzeAgentReferenceBuffer: vi.fn(),
    analyzeCurrentMix: mocks.analyzeCurrentMix,
    analyzeRelationalMixDiagnostics: vi.fn(),
    compareAgentReferenceToProject: vi.fn(),
    compareAgentScopeMeasurements: vi.fn(),
    detectTempo: mocks.detectTempo,
    getAgentMeasurementMetricIds: () => [
        'integratedLoudness',
        'shortTermLoudnessMax',
        'momentaryLoudnessMax',
        'truePeak',
        'rms',
        'crestFactor',
        'dynamicRangeEstimate',
        'spectralCentroid',
        'frequencyBandEnergy',
        'stereoCorrelation',
        'sideEnergyFraction',
        'lowFrequencyStereoContent',
        'transientDensity',
        'onsetCount',
    ],
    measureAgentScopeRender: vi.fn(),
    summarizeFeatures: mocks.summarizeFeatures,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    decodeAudioFile: mocks.decodeAudioFile,
    initializeTrackStripFromSnapshot: mocks.initializeTrackStripFromSnapshot,
    releasePreviewAudioBuffer: mocks.releasePreviewAudioBuffer,
    removeTrackStrip: mocks.removeTrackStrip,
    setTrackGain: mocks.setTrackGain,
    setTrackMute: mocks.setTrackMute,
    setTrackOutput: mocks.setTrackOutput,
    setTrackPan: mocks.setTrackPan,
    setTrackSoloGate: mocks.setTrackSoloGate,
}));

vi.mock('#/modules/Collaboration/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Collaboration/useCases')>()),
    getAssetTransfer: () => ({
        commitDurablePromotionRecovery: mocks.commitDurablePromotionRecovery,
        completeDurableCleanupRecovery: mocks.completeDurableCleanupRecovery,
        completeDurablePromotionRecovery: mocks.completeDurablePromotionRecovery,
        prepareDurableCleanupRecovery: mocks.prepareDurableCleanupRecovery,
        prepareDurablePromotionRecovery: mocks.prepareDurablePromotionRecovery,
        promoteDurableStagedAsset: mocks.promoteDurableStagedAsset,
        protectDurableStagedAssetAcrossTransfer: vi.fn(),
        reopenDurableAsset: mocks.reopenDurableAsset,
        stageDurableAsset: mocks.stageDurableAsset,
        transitionDurablePromotionRecoveryToCleanup: mocks.transitionDurablePromotionRecoveryToCleanup,
    }),
}));

vi.mock('#/modules/Project/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/useCases')>()),
    pickFiles: mocks.pickFiles,
}));

const notificationEventBus = {
    emit: vi.fn(() => Promise.resolve()),
    on: vi.fn(() => () => undefined),
};

function expectPreparedStemResourcesReleased(timesPerStem: number): void {
    const expectedAudioBufferIds = STEM_SOURCE_NAMES.flatMap((name) =>
        Array.from({ length: timesPerStem }, () => `buffer-${name}`)
    ).sort();
    const expectedAssetLeaseIds = STEM_SOURCE_NAMES.flatMap((name) =>
        Array.from({ length: timesPerStem }, () => `lease-${name}`)
    ).sort();
    expect(mocks.releasePreviewAudioBuffer.mock.calls.map(([audioBufferId]) => audioBufferId).sort()).toEqual(
        expectedAudioBufferIds
    );
    const durableCleanupLeaseIds = [
        ...mocks.prepareDurableCleanupRecovery.mock.calls,
        ...mocks.transitionDurablePromotionRecoveryToCleanup.mock.calls,
    ]
        .flatMap(([, bindings]) => bindings as Array<{ leaseId: string }>)
        .map(({ leaseId }) => leaseId)
        .sort();
    expect(durableCleanupLeaseIds).toEqual(expectedAssetLeaseIds);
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

function audioBuffer(duration = 16): AudioBuffer {
    return {
        duration,
        length: duration * 48_000,
        numberOfChannels: 2,
        sampleRate: 48_000,
        copyFromChannel: vi.fn(),
        copyToChannel: vi.fn(),
        getChannelData: () => new Float32Array(duration * 48_000),
    };
}

function confirmationId(): string {
    return (
        chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)?.pendingActionConfirmationId ??
        ''
    );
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

function createProviderPlan(userMessage: string): ProviderCall[] {
    const context = getProviderContext(userMessage);
    if (typeof context.projectRevision !== 'string') {
        throw new TypeError('Expected revision-bound project context');
    }
    const capability = context.stemImportCapability;
    if (capability === undefined) {
        return [];
    }
    if (
        !isRecord(capability) ||
        capability.baseRevision !== context.projectRevision ||
        typeof capability.selectionId !== 'string' ||
        !Array.isArray(capability.stems)
    ) {
        throw new TypeError('Expected revision-bound stem import capability');
    }
    const rolesByName: Record<string, string> = {
        'Kick_120.wav': 'kick',
        'Snare_120.wav': 'snare',
        'Bass_DI_120.wav': 'bass',
        'Guitar_L_120.wav': 'guitar-left',
        'Guitar_R_120.wav': 'guitar-right',
        'Lead_Vocal_120.wav': 'lead-vocal',
        [REPLACEMENT_SOURCE_NAMES[0]]: 'kick',
        [REPLACEMENT_SOURCE_NAMES[1]]: 'snare',
    };
    const stems = capability.stems.map((stem) => {
        if (!isRecord(stem) || typeof stem.stemId !== 'string' || typeof stem.sourceName !== 'string') {
            throw new TypeError('Expected exact selected stem metadata');
        }
        return { stemId: stem.stemId, role: rolesByName[stem.sourceName] };
    });
    return [
        {
            name: 'importStemSet',
            arguments: { selectionId: capability.selectionId, groupName: 'Imported Stems', stems },
        },
    ];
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

function hasApplicationToolReceiptContext(userMessage: string): boolean {
    const evidence = getProviderSection(userMessage, 'relevant_evidence');
    return (
        Array.isArray(evidence.receipts) &&
        evidence.receipts.some(
            (receipt) =>
                isRecord(receipt) &&
                receipt.id === 'application-tool-loop' &&
                isRecord(receipt.summary) &&
                receipt.summary.truncated === false &&
                typeof receipt.summary.value === 'string'
        )
    );
}

function getExpectedCatalogCommandNames(finalCalls: readonly ProviderCall[]): string[] {
    const names = finalCalls.flatMap((call) => {
        if (call.name === 'selectWorkflowCapability') {
            return [];
        }
        if (call.name !== 'command.batch.propose') {
            return [call.name];
        }
        const commands = call.arguments.commands;
        if (!Array.isArray(commands)) {
            return [];
        }
        return commands.flatMap((command) =>
            isRecord(command) && typeof command.name === 'string' ? [command.name] : []
        );
    });
    return [...new Set(names)];
}

function catalogDiscoveryPlan(finalCalls: readonly ProviderCall[]): ProviderCall[] {
    return [
        {
            name: 'agent.catalog.discover',
            arguments: { category: 'command', names: getExpectedCatalogCommandNames(finalCalls) },
        },
    ];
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

function assertDiscoveredCommandSchemas(receipts: readonly unknown[], finalCalls: readonly ProviderCall[]): void {
    const discovery = receipts.find((receipt) => isRecord(receipt) && receipt.toolName === 'agent.catalog.discover');
    if (
        !isRecord(discovery) ||
        discovery.status !== 'success' ||
        discovery.turn !== 1 ||
        !isRecord(discovery.data) ||
        discovery.data.schema !== 'sourdaw.agent-tool-catalog' ||
        discovery.data.schemaVersion !== 1 ||
        discovery.data.category !== 'command' ||
        discovery.data.truncated !== false ||
        !Array.isArray(discovery.data.items)
    ) {
        throw new TypeError('Expected successful command catalog discovery receipt');
    }
    const disclosedNames = new Set<string>();
    for (const item of discovery.data.items) {
        if (
            !isRecord(item) ||
            !isRecord(item.function) ||
            typeof item.function.name !== 'string' ||
            !isRecord(item.function.parameters)
        ) {
            continue;
        }
        disclosedNames.add(item.function.name);
    }
    for (const name of getExpectedCatalogCommandNames(finalCalls)) {
        if (!disclosedNames.has(name)) {
            throw new TypeError(`Expected disclosed command schema for ${name}`);
        }
    }
}

function getStemImportPlanScope(userMessage: string) {
    const context = getProviderContext(userMessage);
    const capability = context.stemImportCapability;
    if (
        !isRecord(capability) ||
        capability.baseRevision !== context.projectRevision ||
        typeof capability.selectionId !== 'string' ||
        !Array.isArray(capability.stems) ||
        !isRecord(capability.constraints) ||
        capability.constraints.preserveExistingProject !== true
    ) {
        throw new TypeError('Expected complete revision-bound stem-import scope');
    }
    return {
        targetIds: [],
        targetRanges: [],
        protectedTargetIds: ['track-guide'],
        protectedRanges: [],
    };
}

function asCommandBatchProposal(userMessage: string, commands: readonly ProviderCall[]): ProviderCall[] {
    return [
        {
            name: 'command.batch.propose',
            arguments: {
                commands,
                plan: {
                    semantic: { classification: 'simple', uncertainty: [] },
                    objective: 'Import, tempo-align, classify, group, and mix the exact selected stem set.',
                    constraints: ['Preserve the existing project and let the application assign every project ID.'],
                    scope: getStemImportPlanScope(userMessage),
                    capabilityIds: ['importStemSet'],
                    assetIds: [],
                    alternatives: [],
                    validationStrategy: ['Validate revision, selection ID, every stem ID, role, and staged asset.'],
                    stoppingConditions: [
                        'Stop if selection, staged assets, project revision, or existing-project protection changes.',
                    ],
                },
            },
        },
    ];
}

function toolCallsResponse(calls: readonly ProviderCall[]): Response {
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
            // A provider that omits usage entirely. A hosted run may not spend its
            // remoteTokens budget on unreported estimates before the loop's own turn limit ends it.
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
}

function getFinalStemImportCalls(
    userMessage: string,
    transformPlan: (plan: ProviderCall[]) => ProviderCall[]
): ProviderCall[] {
    const plan = transformPlan(createProviderPlan(userMessage));
    return withWorkflowCapabilitySelection(
        'stem-import-starting-mix',
        plan.length === 0 ? [] : asCommandBatchProposal(userMessage, plan)
    );
}

function getProviderCallsForUserMessage(
    userMessage: string,
    transformPlan: (plan: ProviderCall[]) => ProviderCall[],
    receipts: readonly unknown[]
): ProviderCall[] {
    if (getProviderContext(userMessage).stemImportCapability === undefined) {
        return withWorkflowCapabilitySelection('stem-import-starting-mix', []);
    }
    const finalCalls = getFinalStemImportCalls(userMessage, transformPlan);
    if (!receipts.some((receipt) => isRecord(receipt) && receipt.toolName === 'agent.catalog.discover')) {
        return catalogDiscoveryPlan(finalCalls);
    }
    assertDiscoveredCommandSchemas(receipts, finalCalls);
    return finalCalls;
}

function createWebLlmResponder(transformPlan: (plan: ProviderCall[]) => ProviderCall[] = (plan) => plan) {
    return (_systemPrompt: string, userMessage: string) => {
        const receipts = hasApplicationToolReceiptContext(userMessage) ? getApplicationToolReceipts(userMessage) : [];
        return Promise.resolve(JSON.stringify(getProviderCallsForUserMessage(userMessage, transformPlan, receipts)));
    };
}

function createHostedResponder(
    transformPlan: (plan: ProviderCall[]) => ProviderCall[] = (plan) => plan
): (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch> {
    return (_input, init) => {
        if (typeof init?.body !== 'string') {
            throw new TypeError('Expected hosted provider request body');
        }
        const userMessage = getHostedUserMessage(init.body);
        // A hosted turn answers the turns behind it natively, so its receipts arrive as tool
        // messages rather than as text folded into the user message.
        return Promise.resolve(
            toolCallsResponse(
                getProviderCallsForUserMessage(userMessage, transformPlan, getReplayedToolReceipts(init.body))
            )
        );
    };
}

function getHostedUserMessage(body: string): string {
    const request: unknown = JSON.parse(body);
    if (!isRecord(request) || !Array.isArray(request.messages)) {
        throw new TypeError('Expected hosted provider messages');
    }
    const message = request.messages.find(
        (entry) => isRecord(entry) && entry.role === 'user' && typeof entry.content === 'string'
    );
    if (!isRecord(message) || typeof message.content !== 'string') {
        throw new TypeError('Expected hosted provider user message');
    }
    return message.content;
}

function useHostedFixture(): void {
    mocks.backend.value = 'cloud';
    mocks.fetch.mockImplementation(createHostedResponder());
}

describe('stem import and starting mix workflow', () => {
    beforeEach(async () => {
        configureAiWorkflowCommandPreflightFixture();
        vi.clearAllMocks();
        mocks.initializeTrackStripFromSnapshot.mockReturnValue({
            acceptance: 'accepted',
            application: 'applied',
            correlation: { appRevision: 0, projectRevision: 'workflow-test-revision' },
            runtimeRevision: 1,
        });
        mocks.backend.value = 'webllm';
        mocks.executeBatchError.value = null;
        vi.stubGlobal('fetch', mocks.fetch);
        // jsdom has no navigator.locks; the durable project checkpoint is
        // written under that lock.
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
            },
        });
        // Production shape: only a batch executed under the durable idempotency ledger
        // reaches a project checkpoint, and only a configured revision provider can expose
        // that checkpoint's exact revision, which the confirmation path requires before it
        // may report a clean commit.
        configureCommandBatchIdempotency({ canExecute: () => true });
        commandProjectRevisionPort.setProvider(captureProjectRevision);
        await cloudSession.clear();
        await cloudSession.replace_runtime({
            provider: 'openai-compatible',
            authentication: 'none',
            session_id: null,
            model: 'fixture-model',
            base_url: 'http://localhost:1234/v1',
        });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('stem import workflow test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' as const }),
            clear: () => undefined,
        });
        commandBatchPreflightPort.setProvider(({ assetReferences, targetIds, projectDocument }) => ({
            audioGraphValid: true,
            availableAssetHashes: assetReferences.flatMap((reference) =>
                reference.assetHash ? [reference.assetHash] : []
            ),
            availableAudioBufferIds: assetReferences.flatMap((reference) =>
                reference.audioBufferId ? [reference.audioBufferId] : []
            ),
            lockedRanges: [],
            projectId: captureProjectIdentity(),
            projectInvariantsValid: true,
            targetFingerprints: captureCommandTargetFingerprints({
                document: projectDocument ?? getCrdtDoc('root'),
                targetIds,
            }),
        }));
        clearAiHistory();
        clearPendingActionConfirmations();
        setArrangementEventBus({ emit: mocks.arrangementEventEmit });
        setNotificationEventBus(notificationEventBus);
        trackStore.set({ tracks: [createTrack('track-guide', 'Guide Mix')], selectedTrackId: null, ghostClips: [] });
        transportStore.set({ ...defaultTransportState, tempo: 100 });
        chatStore.set({ messages: [], isGenerating: false, enableReasoning: true, chatMode: 'prompt' });
        flushAutomergeStorageWrites();

        const files = STEM_SOURCE_NAMES.map((name) => new File([name], name, { type: 'audio/wav' }));
        mocks.pickFiles.mockResolvedValue(files);
        mocks.decodeAudioFile.mockImplementation((file: File) =>
            Promise.resolve({ id: `buffer-${file.name}`, buffer: audioBuffer() })
        );
        mocks.stageDurableAsset.mockImplementation((_file, name) =>
            Promise.resolve({ hash: `hash-${name}`, leaseId: `lease-${name}` })
        );
        mocks.generateWebLlmCompletion.mockImplementation(createWebLlmResponder());
    });

    afterEach(async () => {
        resetAiWorkflowCommandPreflightFixture();
        clearPendingActionConfirmations();
        await cloudSession.clear();
        clearAiHistory();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        transportStore.set({ ...defaultTransportState });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        localStorage.removeItem('sourdaw:command-batch-idempotency:v1');
        vi.unstubAllGlobals();
    });

    it('routes the separate literal role-coefficient import control to the capability before opening the picker', async () => {
        await sendChatMessage(IMPORT_CONTROL_PARAPHRASE);
        expect(confirmationId()).not.toBe('');
    });

    it('re-previews an explicitly selected whole import without preparing stems again', async () => {
        await sendChatMessage(IMPORT_CONTROL_PROMPT);
        const original = getPendingActionConfirmation(confirmationId());
        const batch = original?.approvalSnapshot.commandBatch;
        if (!original || !batch) {
            throw new Error('Expected the original stem confirmation');
        }
        const parsed = parseVersionedCommandBatchEnvelope(batch.serialized, batch.authority);
        if (parsed.status !== 'valid') {
            throw new Error(parsed.reason);
        }
        const selectedIntentGroupIds = parsed.envelope.commands.map((command) => command.commandId);
        const result = await reproposePendingChatActions({ confirmationId: original.id, selectedIntentGroupIds });
        if (result.status !== 'reproposed') {
            throw new Error(JSON.stringify(result));
        }
        expect(mocks.stageDurableAsset).toHaveBeenCalledTimes(STEM_SOURCE_NAMES.length);
        expect(mocks.completeDurableCleanupRecovery).not.toHaveBeenCalled();
    });

    async function proposeTwoIndependentImports(includeCompanion = false, withBoundPlan = false) {
        await sendChatMessage(IMPORT_CONTROL_PROMPT);
        const seed = getPendingActionConfirmation(confirmationId());
        const seedAction = seed?.actions[0];
        if (!seed || seedAction?.type !== 'importStemSet' || !seedAction.payload.stems[0]) {
            throw new Error('Expected a prepared import');
        }
        await cancelPendingChatActions({ confirmationId: seed.id });
        vi.clearAllMocks();
        const actions = ['kept', 'excluded'].map((suffix) => {
            const stem = seedAction.payload.stems[0]!;
            return {
                ...seedAction,
                payload: {
                    ...seedAction.payload,
                    selectionId: `selection-${suffix}`,
                    folderId: `folder-${suffix}`,
                    groupName: `Imported ${suffix}`,
                    stems: [
                        {
                            ...stem,
                            stemId: `stem-${suffix}`,
                            audioBufferId: `buffer-${suffix}`,
                            assetLeaseId: `lease-${suffix}`,
                            assetHash: `hash-${suffix}`,
                            trackId: `track-${suffix}`,
                            clipId: `clip-${suffix}`,
                        },
                    ],
                },
            };
        });
        const runId = `partial-stem-${crypto.randomUUID()}`;
        const revision = captureProjectRevision();
        const group = { groupId: 'partial-stem-fixture-batch', groupLabel: 'Two imports' };
        const plannedActions: AppAction[] = [...actions];
        if (includeCompanion) {
            plannedActions.push({
                type: 'setAutomationMode',
                payload: { trackId: 'track-guide', mode: 'touch', expectedMode: 'read' },
            });
        }
        const actionLabels = plannedActions.map((action) => action.type);
        agentRunLifecycle.create({ runId, request: 'Import two sets', mode: 'apply', createdRevision: revision });
        agentRunLifecycle.transitionPhase({ runId, phase: 'planning' });
        const compiled = compileAgentActionExecution({
            actions: plannedActions,
            actionLabels,
            group,
            intent: 'Import two sets',
            projectRevision: revision,
            runId,
            context: getProjectContext(),
            requiresConfirmation: true,
        });
        if (!compiled.agentApproval) {
            throw new Error('Expected approval');
        }
        const parsed = parseVersionedCommandBatchEnvelope(
            compiled.commandBatch.serialized,
            compiled.commandBatch.authority
        );
        if (parsed.status !== 'valid') {
            throw new Error(parsed.reason);
        }
        let metricGoalState: string | undefined;
        let agentApproval = compiled.agentApproval;
        if (withBoundPlan) {
            metricGoalState = configuredLiteralMetricState(compiled.commandBatch);
            agentApproval = compileAgentRiskApproval({ commandBatch: compiled.commandBatch, metricGoalState });
        }
        if (withBoundPlan) {
            const run = agentRunLifecycle.get(runId);
            if (!run) {
                throw new Error('Expected run');
            }
            agentRunLifecycle.recordPlan({
                runId,
                summary: 'Import two sets',
                commandIds: parsed.envelope.commands.map((command) => command.commandId),
                serializedBatchIdentity: parsed.envelope.idempotencyKey,
                revision,
                scope: run.scope,
                grants: run.grants,
                budgets: run.budgets,
                metricGoalState,
            });
        }
        agentRunLifecycle.recordBatch({
            runId,
            batch: {
                batchId: parsed.envelope.batchId,
                commandIds: parsed.envelope.commands.map((command) => command.commandId),
                status: 'waiting-for-approval',
                receiptIdentity: null,
            },
        });
        const id = persistPromptActionConfirmation({
            runId,
            prompt: 'Import two sets',
            assistantMessageId: 'partial-stem-message',
            actions: plannedActions,
            actionLabels,
            commandEnvelopes: compiled.commandEnvelopes,
            commandBatch: compiled.commandBatch,
            agentApproval,
            metricGoalState,
            affectedIds: [],
            protectedUnchanged: [],
            executionMode: 'atomic',
            group,
            projectRevision: revision,
            parsedCommandBatch: parsed,
            content: 'Import two sets',
        });
        if (!id) {
            throw new Error('Expected the two-import proposal');
        }
        return { id, runId, actions, commandIds: parsed.envelope.commands.map((command) => command.commandId) };
    }

    it('partitions two real command groups and confirms the retained original promotion', async () => {
        const { id, actions, commandIds } = await proposeTwoIndependentImports();
        const totalBytes = actions
            .flatMap((action) => action.payload.stems)
            .reduce((sum, stem) => sum + stem.sourceBytes + stem.decodedBytes, 0);
        const revisionBeforeRepreview = captureProjectRevision();
        const originalTracks = structuredClone(trackStore.value?.tracks);
        const sentinelRelease = vi.fn();
        expect(
            proposePendingActionConfirmation({
                id: 'partial-capacity',
                prompt: 'capacity',
                assistantMessageId: 'capacity',
                actions: [],
                actionLabels: [],
                projectRevision: captureProjectRevision(),
                resourceLease: { bytes: 2 * 1024 * 1024 * 1024 - totalBytes, release: sentinelRelease },
            })
        ).not.toBeNull();
        let finishCleanup: ((value: { status: 'completed' }) => void) | undefined;
        mocks.completeDurableCleanupRecovery.mockResolvedValueOnce({ status: 'failed', reason: 'fixture transient' });
        mocks.completeDurableCleanupRecovery.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finishCleanup = resolve;
                })
        );
        const result = await reproposePendingChatActions({
            confirmationId: id,
            selectedIntentGroupIds: [commandIds[0]!],
        });
        if (result.status !== 'reproposed') {
            throw new Error(JSON.stringify(result));
        }
        expect(getPendingActionConfirmation(result.confirmationId)?.actions).toEqual([actions[0]]);
        expect(getPendingActionConfirmation(id)).toMatchObject({
            status: 'invalidated',
            supersededBy: result.confirmationId,
        });
        await vi.waitFor(() => expect(mocks.completeDurableCleanupRecovery).toHaveBeenCalledTimes(2));
        expect(mocks.releasePreviewAudioBuffer).toHaveBeenCalledExactlyOnceWith('buffer-excluded');
        expect(mocks.prepareDurableCleanupRecovery).toHaveBeenCalledWith('stem-cleanup:["lease-excluded"]', [
            { leaseId: 'lease-excluded', expectedHash: 'hash-excluded' },
        ]);
        const overflowRelease = vi.fn();
        expect(
            proposePendingActionConfirmation({
                id: 'overflow',
                prompt: 'overflow',
                assistantMessageId: 'overflow',
                actions: [],
                actionLabels: [],
                projectRevision: captureProjectRevision(),
                resourceLease: { bytes: 1, release: overflowRelease },
            })
        ).toBeNull();
        expect(overflowRelease).toHaveBeenCalledOnce();
        expect(sentinelRelease).not.toHaveBeenCalled();
        expect(captureProjectRevision()).toBe(revisionBeforeRepreview);
        finishCleanup?.({ status: 'completed' });
        await vi.waitFor(() => expect(mocks.completeDurableCleanupRecovery).toHaveBeenCalledTimes(2));
        await expect(cancelPendingChatActions({ confirmationId: id })).resolves.toEqual({
            status: 'not_pending',
            currentStatus: 'invalidated',
        });
        await expect(confirmPendingChatActions({ confirmationId: id })).resolves.toEqual({
            status: 'not_pending',
            currentStatus: 'invalidated',
        });
        await expect(confirmPendingChatActions({ confirmationId: result.confirmationId })).resolves.toEqual({
            status: 'executed',
        });
        expect(mocks.prepareDurablePromotionRecovery).toHaveBeenCalledWith(
            `stem-promotion:${id}`,
            [{ leaseId: 'lease-kept', expectedHash: 'hash-kept' }],
            expect.anything()
        );
        expect(mocks.releasePreviewAudioBuffer).toHaveBeenCalledExactlyOnceWith('buffer-excluded');
        const committedTracks = structuredClone(trackStore.value?.tracks);
        expect(committedTracks?.find((track) => track.id === 'track-kept')?.clips[0]).toMatchObject({
            id: 'clip-kept',
            audioBufferId: 'buffer-kept',
        });
        expect(committedTracks?.find((track) => track.id === 'track-excluded')).toBeUndefined();
        expect(committedTracks?.find((track) => track.id === 'track-guide')).toEqual(
            originalTracks?.find((track) => track.id === 'track-guide')
        );
        expect(undoStore.value?.past).toHaveLength(1);
        await undo();
        expect(trackStore.value?.tracks).toEqual(originalTracks);
        expect(undoStore.value?.future).toHaveLength(1);
        await redo();
        expect(trackStore.value?.tracks).toEqual(committedTracks);
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it('cancels only retained stems after a partial replacement', async () => {
        const { id, commandIds } = await proposeTwoIndependentImports();
        const result = await reproposePendingChatActions({
            confirmationId: id,
            selectedIntentGroupIds: [commandIds[0]!],
        });
        if (result.status !== 'reproposed') {
            throw new Error(JSON.stringify(result));
        }
        await vi.waitFor(() =>
            expect(mocks.completeDurableCleanupRecovery).toHaveBeenCalledWith('stem-cleanup:["lease-excluded"]')
        );
        await expect(cancelPendingChatActions({ confirmationId: result.confirmationId })).resolves.toEqual({
            status: 'cancelled',
        });
        expect(mocks.transitionDurablePromotionRecoveryToCleanup).toHaveBeenCalledExactlyOnceWith(
            `stem-promotion:${id}`,
            [{ leaseId: 'lease-kept', expectedHash: 'hash-kept' }]
        );
        expect(mocks.releasePreviewAudioBuffer.mock.calls.map(([buffer]) => buffer).sort()).toEqual([
            'buffer-excluded',
            'buffer-kept',
        ]);
        await expect(cancelPendingChatActions({ confirmationId: result.confirmationId })).resolves.toEqual({
            status: 'not_pending',
            currentStatus: 'cancelled',
        });
        expect(mocks.releasePreviewAudioBuffer).toHaveBeenCalledTimes(2);
    });

    it('re-previews an independent companion and cleans every excluded import', async () => {
        const { id, commandIds } = await proposeTwoIndependentImports(true);
        const result = await reproposePendingChatActions({
            confirmationId: id,
            selectedIntentGroupIds: [commandIds[2]!],
        });
        if (result.status !== 'reproposed') {
            throw new Error(JSON.stringify(result));
        }
        expect(getPendingActionConfirmation(result.confirmationId)?.actions.map((action) => action.type)).toEqual([
            'setAutomationMode',
        ]);
        await vi.waitFor(() =>
            expect(mocks.completeDurableCleanupRecovery).toHaveBeenCalledWith(
                'stem-cleanup:["lease-excluded","lease-kept"]'
            )
        );
        expect(mocks.releasePreviewAudioBuffer.mock.calls.map(([buffer]) => buffer).sort()).toEqual([
            'buffer-excluded',
            'buffer-kept',
        ]);
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-guide')?.automationMode).toBe('read');
        await expect(confirmPendingChatActions({ confirmationId: result.confirmationId })).resolves.toEqual({
            status: 'executed',
        });
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-guide')?.automationMode).toBe('touch');
    });

    it('refuses an unknown same-count group selection without releasing resources', async () => {
        const { id } = await proposeTwoIndependentImports();
        const result = await reproposePendingChatActions({
            confirmationId: id,
            selectedIntentGroupIds: ['unknown-a', 'unknown-b'],
        });
        expect(result).toEqual({ status: 'rejected', reason: 'Unknown intent group: unknown-a' });
        expect(getPendingActionConfirmation(id)).toMatchObject({ status: 'proposed', supersededBy: null });
        expect(mocks.releasePreviewAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.prepareDurableCleanupRecovery).not.toHaveBeenCalled();
    });

    it.each(['prepare', 'complete'] as const)(
        'retries retained cancellation after %s failure without rereleasing its buffer',
        async (failure) => {
            const { id, commandIds } = await proposeTwoIndependentImports();
            const result = await reproposePendingChatActions({
                confirmationId: id,
                selectedIntentGroupIds: [commandIds[0]!],
            });
            if (result.status !== 'reproposed') {
                throw new Error(JSON.stringify(result));
            }
            await vi.waitFor(() =>
                expect(mocks.completeDurableCleanupRecovery).toHaveBeenCalledWith('stem-cleanup:["lease-excluded"]')
            );
            if (failure === 'prepare') {
                mocks.transitionDurablePromotionRecoveryToCleanup.mockResolvedValueOnce({
                    status: 'failed',
                    reason: 'fixture transition failure',
                });
            } else {
                mocks.completeDurableCleanupRecovery.mockResolvedValueOnce({
                    status: 'failed',
                    reason: 'fixture completion failure',
                });
            }
            await expect(cancelPendingChatActions({ confirmationId: result.confirmationId })).rejects.toThrow();
            await expect(cancelPendingChatActions({ confirmationId: result.confirmationId })).resolves.toEqual({
                status: 'cancelled',
            });
            expect(mocks.releasePreviewAudioBuffer.mock.calls.filter(([id]) => id === 'buffer-kept')).toHaveLength(1);
        }
    );

    it('keeps an unrelated live lease when replacing at the confirmation count limit', async () => {
        const unrelatedRelease = vi.fn();
        proposePendingActionConfirmation({
            id: 'unrelated-capacity-card',
            prompt: 'unrelated',
            assistantMessageId: 'unrelated',
            actions: [],
            actionLabels: [],
            projectRevision: captureProjectRevision(),
            resourceLease: { bytes: 1, release: unrelatedRelease },
        });
        const { id, commandIds } = await proposeTwoIndependentImports();
        while (
            (pendingActionConfirmationStore.value?.confirmations.length ?? 0) <
            PENDING_ACTION_CONFIRMATION_RETENTION_POLICY.maxCount
        ) {
            const n = pendingActionConfirmationStore.value?.confirmations.length ?? 0;
            proposePendingActionConfirmation({
                id: `filler-${String(n)}`,
                prompt: 'filler',
                assistantMessageId: `filler-${String(n)}`,
                actions: [],
                actionLabels: [],
                projectRevision: captureProjectRevision(),
            });
        }
        const result = await reproposePendingChatActions({
            confirmationId: id,
            selectedIntentGroupIds: [commandIds[0]!],
        });
        if (result.status !== 'reproposed') {
            throw new Error(JSON.stringify(result));
        }
        expect(getPendingActionConfirmation('unrelated-capacity-card')?.status).toBe('proposed');
        expect(unrelatedRelease).not.toHaveBeenCalled();
    });

    it('keeps the source actionable when durable replacement batch persistence is refused', async () => {
        const { id, runId, commandIds } = await proposeTwoIndependentImports();
        const durableBefore = readPersistedAgentRunText();
        const originalRows = structuredClone(agentRunLifecycle.get(runId)?.batches);
        const originalSetItem = Storage.prototype.setItem;
        const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
            if (
                key === `sourdaw-agent-runs:run:${runId}` &&
                value.includes('partial-stem-fixture-batch') &&
                value.includes('cancelled') &&
                value.includes('waiting-for-approval')
            ) {
                throw new Error('fixture replacement run persistence failure');
            }
            return originalSetItem.call(this, key, value);
        });
        try {
            await expect(
                reproposePendingChatActions({ confirmationId: id, selectedIntentGroupIds: [commandIds[0]!] })
            ).resolves.toEqual({
                status: 'rejected',
                reason: 'The re-preview could not be saved locally. The original proposal is still available.',
            });
            expect(chatStore.value?.messages.at(-1)?.content).toContain('The re-preview could not be saved locally');
            expect(storage).toHaveBeenCalled();
            expect(getPendingActionConfirmation(id)).toMatchObject({ status: 'proposed', supersededBy: null });
            expect(readPersistedAgentRunText()).toBe(durableBefore);
            expect(agentRunLifecycle.get(runId)?.batches).toEqual(originalRows);
            expect(mocks.releasePreviewAudioBuffer).not.toHaveBeenCalled();
        } finally {
            storage.mockRestore();
        }
        const retried = await reproposePendingChatActions({
            confirmationId: id,
            selectedIntentGroupIds: [commandIds[0]!],
        });
        if (retried.status !== 'reproposed') {
            throw new Error(JSON.stringify(retried));
        }
        expect(getPendingActionConfirmation(id)).toMatchObject({
            status: 'invalidated',
            supersededBy: retried.confirmationId,
        });
        const replacement = getPendingActionConfirmation(retried.confirmationId);
        const replacementBatch = replacement?.approvalSnapshot.commandBatch;
        if (!replacementBatch) {
            throw new Error('Expected replacement batch');
        }
        const parsedReplacement = parseVersionedCommandBatchEnvelope(
            replacementBatch.serialized,
            replacementBatch.authority
        );
        if (parsedReplacement.status !== 'valid') {
            throw new Error(parsedReplacement.reason);
        }
        expect(agentRunLifecycle.get(runId)?.batches).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ batchId: 'partial-stem-fixture-batch', status: 'cancelled' }),
                expect.objectContaining({
                    batchId: parsedReplacement.envelope.batchId,
                    status: 'waiting-for-approval',
                }),
            ])
        );
        expect(readPersistedAgentRunText()).toContain(parsedReplacement.envelope.batchId);
        await expect(confirmPendingChatActions({ confirmationId: id })).resolves.toEqual({
            status: 'not_pending',
            currentStatus: 'invalidated',
        });
        await expect(cancelPendingChatActions({ confirmationId: id })).resolves.toEqual({
            status: 'not_pending',
            currentStatus: 'invalidated',
        });
        await expect(cancelPendingChatActions({ confirmationId: retried.confirmationId })).resolves.toEqual({
            status: 'cancelled',
        });
    });

    it('keeps a bound stem proposal intact when its replacement plan cannot be persisted', async () => {
        const { id, runId, commandIds } = await proposeTwoIndependentImports(false, true);
        const original = getPendingActionConfirmation(id);
        const originalRun = structuredClone(agentRunLifecycle.get(runId));
        const oldPlan = originalRun?.plan;
        const durableBefore = readPersistedAgentRunText();
        const revisionBefore = captureProjectRevision();
        if (!oldPlan?.metricGoalState || !original?.approvalSnapshot.commandBatch) {
            throw new Error('Expected a bound source');
        }
        const originalBatch = parseVersionedCommandBatchEnvelope(
            original.approvalSnapshot.commandBatch.serialized,
            original.approvalSnapshot.commandBatch.authority
        );
        if (originalBatch.status !== 'valid') {
            throw new Error(originalBatch.reason);
        }
        expect(originalBatch.envelope.commands.map((command) => command.commandId)).toEqual(commandIds);
        expect(commandIds).toHaveLength(2);
        const setItem = Storage.prototype.setItem;
        let denied = false;
        const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
            if (
                key === `sourdaw-agent-runs:run:${runId}` &&
                value.includes('partial-stem-fixture-batch') &&
                value.includes('cancelled')
            ) {
                denied = true;
                throw new Error('fixture plan persistence denied');
            }
            setItem.call(this, key, value);
        });
        try {
            const result = await reproposePendingChatActions({
                confirmationId: id,
                selectedIntentGroupIds: [commandIds[0]!],
            });
            expect(denied).toBe(true);
            expect(result).toEqual({
                status: 'rejected',
                reason: 'The re-preview could not be saved locally. The original proposal is still available.',
            });
            expect(getPendingActionConfirmation(id)).toMatchObject({ status: 'proposed', supersededBy: null });
            expect(agentRunLifecycle.get(runId)).toEqual(originalRun);
            expect(readPersistedAgentRunText()).toBe(durableBefore);
            expect(mocks.releasePreviewAudioBuffer).not.toHaveBeenCalled();
            expect(captureProjectRevision()).toBe(revisionBefore);
        } finally {
            storage.mockRestore();
        }
        const retried = await reproposePendingChatActions({
            confirmationId: id,
            selectedIntentGroupIds: [commandIds[0]!],
        });
        if (retried.status !== 'reproposed') {
            throw new Error(JSON.stringify(retried));
        }
        const successor = getPendingActionConfirmation(retried.confirmationId);
        const livePlan = agentRunLifecycle.get(runId)?.plan;
        const durablePlan = createAgentRunLocalStorage()
            .get()
            ?.runs.find((run) => run.runId === runId)?.plan;
        expect(successor?.approvalSnapshot.metricGoalState).not.toBe(oldPlan.metricGoalState);
        expect(livePlan?.metricGoalState).toBe(successor?.approvalSnapshot.metricGoalState);
        expect(durablePlan).toEqual(livePlan);
        const replacementBatch = successor?.approvalSnapshot.commandBatch;
        if (!replacementBatch) {
            throw new Error('Expected replacement batch');
        }
        const parsedReplacement = parseVersionedCommandBatchEnvelope(
            replacementBatch.serialized,
            replacementBatch.authority
        );
        if (parsedReplacement.status !== 'valid') {
            throw new Error(parsedReplacement.reason);
        }
        const refreshedIds = parsedReplacement.envelope.commands.map((command) => command.commandId);
        expect(refreshedIds).toHaveLength(1);
        expect(commandIds).not.toContain(refreshedIds[0]);
        expect(parsedReplacement.envelope.idempotencyKey).not.toBe(originalBatch.envelope.idempotencyKey);
        expect(livePlan).toMatchObject({
            commandIds: refreshedIds,
            serializedBatchIdentity: parsedReplacement.envelope.idempotencyKey,
        });
        const durableRun = createAgentRunLocalStorage()
            .get()
            ?.runs.find((run) => run.runId === runId);
        expect(durableRun?.plan).toMatchObject({
            commandIds: refreshedIds,
            serializedBatchIdentity: parsedReplacement.envelope.idempotencyKey,
        });
        expect(durableRun?.batches).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ batchId: originalBatch.envelope.batchId, status: 'cancelled', commandIds }),
                expect.objectContaining({
                    batchId: parsedReplacement.envelope.batchId,
                    status: 'waiting-for-approval',
                    commandIds: refreshedIds,
                }),
            ])
        );
        expect(mocks.releasePreviewAudioBuffer).not.toHaveBeenCalledWith('buffer-kept');
        expect(mocks.prepareDurablePromotionRecovery).not.toHaveBeenCalled();
        expect(captureProjectRevision()).toBe(revisionBefore);
        await expect(confirmPendingChatActions({ confirmationId: retried.confirmationId })).resolves.toEqual({
            status: 'executed',
        });
    });

    it('keeps durable run authority coherent when the waiting phase write is refused', async () => {
        const { id, runId, commandIds } = await proposeTwoIndependentImports(false, true);
        const revision = captureProjectRevision();
        const setItem = Storage.prototype.setItem;
        const partKey = `sourdaw-agent-runs:run:${runId}`;
        const writes: string[] = [];
        const observation: { firstCommit: ReturnType<typeof agentRunLifecycle.get> } = { firstCommit: null };
        let denied = false;
        const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
            if (key === partKey && value.includes('"status":"cancelled"')) {
                writes.push(value);
                if (observation.firstCommit && value.includes('"phase":"waiting-for-approval"')) {
                    denied = true;
                    throw new Error('fixture redundant waiting-phase storage refusal');
                }
            }
            setItem.call(this, key, value);
            if (key === partKey && !observation.firstCommit && value.includes('"status":"cancelled"')) {
                observation.firstCommit =
                    createAgentRunLocalStorage()
                        .get()
                        ?.runs.find((run) => run.runId === runId) ?? null;
            }
        });
        try {
            const result = await reproposePendingChatActions({
                confirmationId: id,
                selectedIntentGroupIds: [commandIds[0]!],
            });
            if (result.status !== 'reproposed') {
                throw new Error(JSON.stringify(result));
            }
            const live = agentRunLifecycle.get(runId);
            const durable = createAgentRunLocalStorage()
                .get()
                ?.runs.find((run) => run.runId === runId);
            const successor = getPendingActionConfirmation(result.confirmationId);
            expect(denied).toBe(false);
            expect(writes).toHaveLength(1);
            expect(observation.firstCommit?.phase).toBe('waiting-for-approval');
            expect(observation.firstCommit?.batches).toEqual(live?.batches);
            expect(observation.firstCommit?.plan).toEqual(live?.plan);
            expect(durable).toEqual(live);
            expect(getPendingActionConfirmation(id)).toMatchObject({
                status: 'invalidated',
                supersededBy: result.confirmationId,
            });
            expect(successor).toMatchObject({ status: 'proposed' });
            expect(
                successor?.actions.flatMap((action) =>
                    action.type === 'importStemSet' ? action.payload.stems.map((stem) => stem.audioBufferId) : []
                )
            ).toEqual(['buffer-kept']);
            expect(mocks.releasePreviewAudioBuffer).toHaveBeenCalledExactlyOnceWith('buffer-excluded');
            expect(mocks.prepareDurableCleanupRecovery).toHaveBeenCalledWith('stem-cleanup:["lease-excluded"]', [
                { leaseId: 'lease-excluded', expectedHash: 'hash-excluded' },
            ]);
            expect(captureProjectRevision()).toBe(revision);
        } finally {
            storage.mockRestore();
        }
    });

    it('keeps bound plan identity for an unchanged whole stem re-preview', async () => {
        const { id, runId, commandIds } = await proposeTwoIndependentImports(false, true);
        const source = getPendingActionConfirmation(id);
        const sourceBatch = source?.approvalSnapshot.commandBatch;
        if (!sourceBatch) {
            throw new Error('Expected source batch');
        }
        const parsedSource = parseVersionedCommandBatchEnvelope(sourceBatch.serialized, sourceBatch.authority);
        if (parsedSource.status !== 'valid') {
            throw new Error(parsedSource.reason);
        }
        const revisionBefore = captureProjectRevision();
        const result = await reproposePendingChatActions({ confirmationId: id });
        if (result.status !== 'reproposed') {
            throw new Error(JSON.stringify(result));
        }
        const successor = getPendingActionConfirmation(result.confirmationId);
        const successorBatch = successor?.approvalSnapshot.commandBatch;
        if (!successorBatch) {
            throw new Error('Expected replacement batch');
        }
        const parsed = parseVersionedCommandBatchEnvelope(successorBatch.serialized, successorBatch.authority);
        if (parsed.status !== 'valid') {
            throw new Error(parsed.reason);
        }
        expect(parsed.envelope.commands.map((command) => command.commandId)).toEqual(commandIds);
        expect(parsed.envelope.idempotencyKey).toBe(parsedSource.envelope.idempotencyKey);
        const run = createAgentRunLocalStorage()
            .get()
            ?.runs.find((candidate) => candidate.runId === runId);
        expect(run?.plan).toMatchObject({ commandIds, serializedBatchIdentity: parsed.envelope.idempotencyKey });
        expect(run?.batches).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    batchId: parsed.envelope.batchId,
                    status: 'waiting-for-approval',
                    commandIds,
                }),
            ])
        );
        expect(captureProjectRevision()).toBe(revisionBefore);
        expect(mocks.releasePreviewAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.prepareDurablePromotionRecovery).not.toHaveBeenCalled();
    });

    it('reports the batch capacity refusal while keeping the prepared proposal unchanged', async () => {
        const { id, runId, commandIds } = await proposeTwoIndependentImports();
        const state = readAgentRunState();
        const run = state.runs.find((candidate) => candidate.runId === runId);
        if (!run) {
            throw new Error('Expected the pending run');
        }
        const filler = Array.from({ length: MAX_COLLECTION_LENGTH - run.batches.length }, (_, index) => ({
            batchId: `prior-batch-${String(index)}`,
            commandIds: [],
            status: 'cancelled' as const,
            receiptIdentity: null,
        }));
        persistAgentRunState({
            ...state,
            runs: state.runs.map((candidate) =>
                candidate.runId === runId ? { ...candidate, batches: [...candidate.batches, ...filler] } : candidate
            ),
        });
        const before = agentRunLifecycle.get(runId);
        const durable = readPersistedAgentRunText();
        const revision = captureProjectRevision();
        const result = await reproposePendingChatActions({ confirmationId: id, selectedIntentGroupIds: commandIds });
        expect(result).toEqual({
            status: 'rejected',
            reason: `the run cannot hold more than ${String(MAX_COLLECTION_LENGTH)} entries in run.batches`,
        });
        expect(chatStore.value?.messages.at(-1)?.content).toContain('run.batches');
        expect(getPendingActionConfirmation(id)).toMatchObject({ status: 'proposed', supersededBy: null });
        expect(agentRunLifecycle.get(runId)).toEqual(before);
        expect(readPersistedAgentRunText()).toBe(durable);
        expect(captureProjectRevision()).toBe(revision);
        expect(mocks.releasePreviewAudioBuffer).not.toHaveBeenCalled();
    });

    it('re-previews and cancels despite refused cleanup of an obsolete run part', async () => {
        const { id, runId, commandIds } = await proposeTwoIndependentImports();
        const orphan = 'sourdaw-agent-runs:run:obsolete-fixture';
        localStorage.setItem(orphan, 'obsolete');
        const removeItem = Storage.prototype.removeItem;
        const setItem = vi.spyOn(Storage.prototype, 'setItem');
        const removal = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key) {
            if (key === orphan) {
                throw new Error('fixture orphan cleanup denied');
            }
            removeItem.call(this, key);
        });
        try {
            const result = await reproposePendingChatActions({
                confirmationId: id,
                selectedIntentGroupIds: [commandIds[0]!],
            });
            if (result.status !== 'reproposed') {
                throw new Error(JSON.stringify(result));
            }
            expect(setItem).toHaveBeenCalled();
            expect(removal).toHaveBeenCalledWith(orphan);
            expect(
                createAgentRunLocalStorage()
                    .get()
                    ?.runs.find((run) => run.runId === runId)
            ).toEqual(agentRunLifecycle.get(runId));
            await expect(cancelPendingChatActions({ confirmationId: result.confirmationId })).resolves.toEqual({
                status: 'cancelled',
            });
            expect(
                createAgentRunLocalStorage()
                    .get()
                    ?.runs.find((run) => run.runId === runId)
            ).toEqual(agentRunLifecycle.get(runId));
            expect(mocks.releasePreviewAudioBuffer.mock.calls.map(([buffer]) => buffer).sort()).toEqual([
                'buffer-excluded',
                'buffer-kept',
            ]);
        } finally {
            removal.mockRestore();
        }
        await cancelPendingChatActions({ confirmationId: id });
    });

    it('imports, aligns, classifies, groups, applies explicit role coefficients, receipts, and replays the selected stems', async () => {
        const originalTracks = structuredClone(trackStore.value?.tracks ?? []);

        await sendChatMessage(IMPORT_CONTROL_PROMPT);

        const confirmation = getPendingActionConfirmation(confirmationId());
        expect(confirmation).not.toBeNull();
        expect(confirmation?.actions).toHaveLength(1);
        expect(confirmation?.actionLabels).toEqual([
            'Import 6 stems into folder "Imported Stems" at 100 BPM: Kick (kick, 0.8 gain, center), Snare (snare, 0.7 gain, center), Bass DI (bass, 0.72 gain, center), Guitar L (guitar-left, 0.62 gain, -20 pan), Guitar R (guitar-right, 0.62 gain, +20 pan), Lead Vocal (lead-vocal, 0.7 gain, center); time-stretch every 120 BPM source to 100 BPM',
        ]);
        expect(confirmation?.protectedUnchanged).toContainEqual({ id: 'track-guide', name: 'Guide Mix' });
        await expect(confirmPendingChatActions({ confirmationId: confirmation!.id })).resolves.toEqual({
            status: 'executed',
        });
        expect(mocks.promoteDurableStagedAsset).toHaveBeenCalledTimes(6);
        expect(mocks.completeDurablePromotionRecovery).toHaveBeenCalledOnce();
        expect(mocks.completeDurableCleanupRecovery).not.toHaveBeenCalled();

        const committedTracks = structuredClone(trackStore.value?.tracks ?? []);
        expect(committedTracks).toHaveLength(8);
        const folder = committedTracks.find((track) => track.kind === 'folder');
        expect(folder?.name).toBe('Imported Stems');
        expect(committedTracks.filter((track) => track.parentId === folder?.id)).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ name: 'Kick', gain: 0.8, pan: 0 }),
                expect.objectContaining({ name: 'Snare', gain: 0.7, pan: 0 }),
                expect.objectContaining({ name: 'Bass DI', gain: 0.72, pan: 0 }),
                expect.objectContaining({ name: 'Guitar L', gain: 0.62, pan: -20 }),
                expect.objectContaining({ name: 'Guitar R', gain: 0.62, pan: 20 }),
                expect.objectContaining({ name: 'Lead Vocal', gain: 0.7, pan: 0 }),
            ])
        );
        for (const track of committedTracks.filter((candidate) => candidate.parentId === folder?.id)) {
            expect(track.clips).toHaveLength(1);
            expect(track.clips[0]).toMatchObject({
                startBeat: 0,
                endBeat: 32,
                stretchMode: 'timestretch',
                stretchRatio: 100 / 120,
            });
        }
        expect(committedTracks.find((track) => track.id === 'track-guide')).toEqual(originalTracks[0]);
        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain(confirmation?.actionLabels[0]);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(0);

        await undo();
        expect(trackStore.value?.tracks).toEqual(originalTracks);
        expect(undoStore.value?.future).toHaveLength(1);
        await redo();
        expect(trackStore.value?.tracks).toEqual(committedTracks);
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it('normalizes the hosted provider plan from the same revision-bound selected-stem capability', async () => {
        useHostedFixture();

        await sendChatMessage(IMPORT_CONTROL_PROMPT);

        const confirmation = getPendingActionConfirmation(confirmationId());
        expect(confirmation?.actions).toEqual([
            expect.objectContaining({
                type: 'importStemSet',
                payload: expect.objectContaining({
                    groupName: 'Imported Stems',
                    projectTempo: 100,
                    stems: expect.arrayContaining([
                        expect.objectContaining({ sourceName: 'Kick_120.wav', role: 'kick', trackGain: 0.8 }),
                        expect.objectContaining({
                            sourceName: 'Lead_Vocal_120.wav',
                            role: 'lead-vocal',
                            trackGain: 0.7,
                        }),
                    ]),
                }),
            }),
        ]);
        expect(mocks.fetch).toHaveBeenCalledTimes(3);
        await expect(confirmPendingChatActions({ confirmationId: confirmation!.id })).resolves.toEqual({
            status: 'executed',
        });
    });

    it('treats closing the picker as cancellation after semantic selection without project writes', async () => {
        const originalTracks = structuredClone(trackStore.value?.tracks ?? []);
        mocks.pickFiles.mockResolvedValue(null);

        await sendChatMessage(IMPORT_CONTROL_PROMPT);

        expect(mocks.generateWebLlmCompletion).toHaveBeenCalledTimes(1);
        expect(mocks.fetch).not.toHaveBeenCalled();
        expect(confirmationId()).toBe('');
        expect(trackStore.value?.tracks).toEqual(originalTracks);
        expect(mocks.releasePreviewAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.completeDurableCleanupRecovery).not.toHaveBeenCalled();
    });

    it('stops sequential preparation between expensive stems and releases staged resources', async () => {
        let resolveFirstDecode: ((value: { id: string; buffer: AudioBuffer }) => void) | undefined;
        mocks.decodeAudioFile.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFirstDecode = resolve;
                })
        );

        const sending = sendChatMessage(IMPORT_CONTROL_PROMPT);
        await vi.waitFor(() => expect(mocks.decodeAudioFile).toHaveBeenCalledTimes(1));
        stopGenerating();
        resolveFirstDecode?.({ id: 'buffer-Kick_120.wav', buffer: audioBuffer() });
        await sending;

        expect(mocks.decodeAudioFile).toHaveBeenCalledTimes(1);
        expect(mocks.generateWebLlmCompletion).toHaveBeenCalledTimes(1);
        expect(confirmationId()).toBe('');
        expect(mocks.releasePreviewAudioBuffer).toHaveBeenCalledWith('buffer-Kick_120.wav');
        expect(mocks.stageDurableAsset).not.toHaveBeenCalled();
    });

    it('preserves numbered stem names instead of collapsing them to ambiguous tracks', async () => {
        mocks.pickFiles.mockResolvedValue([
            new File(['vocal-one'], 'Backing_Vocal_01.wav', { type: 'audio/wav' }),
            new File(['vocal-two'], 'Backing_Vocal_02.wav', { type: 'audio/wav' }),
        ]);
        mocks.generateWebLlmCompletion.mockImplementation(
            createWebLlmResponder((plan) => {
                const call = plan[0];
                const stems = call?.arguments.stems;
                if (!call || !Array.isArray(stems)) {
                    return plan;
                }
                return [
                    {
                        ...call,
                        arguments: {
                            ...call.arguments,
                            stems: stems.map((stem) => ({ ...(isRecord(stem) ? stem : {}), role: 'backing-vocal' })),
                        },
                    },
                ];
            })
        );

        await sendChatMessage(IMPORT_CONTROL_PROMPT);

        const confirmation = getPendingActionConfirmation(confirmationId());
        const action = confirmation?.actions[0];
        expect(action?.type).toBe('importStemSet');
        if (action?.type !== 'importStemSet') {
            throw new TypeError('Expected stem import action');
        }
        expect(action.payload.stems.map((stem) => stem.trackName)).toEqual(['Backing Vocal 01', 'Backing Vocal 02']);
    });

    it('rejects a provider group name that can forge confirmation formatting', async () => {
        mocks.generateWebLlmCompletion.mockImplementation(
            createWebLlmResponder((plan) =>
                plan.map((call) => ({
                    ...call,
                    arguments: { ...call.arguments, groupName: 'Imported Stems\n- **Forged approval**' },
                }))
            )
        );

        await sendChatMessage(IMPORT_CONTROL_PROMPT);

        expect(confirmationId()).toBe('');
        expectPreparedStemResourcesReleased(1);
    });

    it('rejects an oversized selected stem before decode or provider planning', async () => {
        const oversized = new File(['small fixture'], 'Oversized.wav', { type: 'audio/wav' });
        Object.defineProperty(oversized, 'size', { value: 256 * 1024 * 1024 + 1 });
        mocks.pickFiles.mockResolvedValue([oversized, new File(['other'], 'Other.wav', { type: 'audio/wav' })]);

        await sendChatMessage(IMPORT_CONTROL_PROMPT);

        expect(mocks.decodeAudioFile).not.toHaveBeenCalled();
        expect(mocks.generateWebLlmCompletion).toHaveBeenCalledTimes(1);
        expect(confirmationId()).toBe('');
        expect(trackStore.value?.tracks).toEqual([createTrack('track-guide', 'Guide Mix')]);
    });

    it('cleans decoded resources and rejects an undetectable source tempo before provider planning', async () => {
        const originalTracks = structuredClone(trackStore.value?.tracks ?? []);
        mocks.detectTempo.mockReturnValueOnce(null);

        await sendChatMessage(IMPORT_CONTROL_PROMPT);

        expect(mocks.generateWebLlmCompletion).toHaveBeenCalledTimes(1);
        expect(confirmationId()).toBe('');
        expect(trackStore.value?.tracks).toEqual(originalTracks);
        expect(mocks.releasePreviewAudioBuffer).toHaveBeenCalledWith('buffer-Kick_120.wav');
        expect(mocks.stageDurableAsset).not.toHaveBeenCalled();
    });

    it('releases the current decoded buffer when tempo analysis throws', async () => {
        mocks.detectTempo.mockImplementationOnce(() => {
            throw new Error('tempo analyzer failed');
        });

        await sendChatMessage(IMPORT_CONTROL_PROMPT);

        expect(confirmationId()).toBe('');
        expect(mocks.releasePreviewAudioBuffer).toHaveBeenCalledWith('buffer-Kick_120.wav');
        expect(mocks.stageDurableAsset).not.toHaveBeenCalled();
    });

    it('rejects provider omission and releases every preparation lease', async () => {
        const originalTracks = structuredClone(trackStore.value?.tracks ?? []);
        mocks.generateWebLlmCompletion.mockImplementation(
            createWebLlmResponder((plan) => {
                const call = plan[0];
                const stems = call?.arguments.stems;
                if (!call || !Array.isArray(stems)) {
                    return plan;
                }
                return [{ ...call, arguments: { ...call.arguments, stems: stems.slice(0, -1) } }];
            })
        );

        await sendChatMessage(IMPORT_CONTROL_PROMPT);

        expect(confirmationId()).toBe('');
        expect(trackStore.value?.tracks).toEqual(originalTracks);
        expectPreparedStemResourcesReleased(1);
    });

    it('releases preparation-owned resources when the user cancels the exact proposal', async () => {
        const originalTracks = structuredClone(trackStore.value?.tracks ?? []);
        await sendChatMessage(IMPORT_CONTROL_PROMPT);
        const confirmation = getPendingActionConfirmation(confirmationId());

        await expect(cancelPendingChatActions({ confirmationId: confirmation!.id })).resolves.toEqual({
            status: 'cancelled',
        });
        expect(trackStore.value?.tracks).toEqual(originalTracks);
        expectPreparedStemResourcesReleased(1);
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('releases the newly prepared stems when the predecessor is cancelled during refinement planning', async () => {
        const originalTracks = structuredClone(trackStore.value?.tracks ?? []);
        await sendChatMessage(IMPORT_CONTROL_PROMPT);
        const predecessorId = confirmationId();
        const predecessorRunId = getPendingActionConfirmation(predecessorId)?.runId;
        expect(predecessorRunId).toBeTruthy();
        const priorRunIds = new Set(agentRunStore.value?.runs.map((run) => run.runId) ?? []);

        const nextFiles = REPLACEMENT_SOURCE_NAMES.map((name) => new File([name], name, { type: 'audio/wav' }));
        mocks.pickFiles.mockImplementationOnce(async () => {
            expect(await cancelPendingChatActions({ confirmationId: predecessorId })).toEqual({ status: 'cancelled' });
            return nextFiles;
        });
        let capturedPendingId: string | undefined;
        let returnedRefinement = false;
        mocks.generateWebLlmCompletion.mockImplementation((_systemPrompt: string, userMessage: string) => {
            const thread = getProviderSection(userMessage, 'thread_context');
            const pending = thread.pendingProposal;
            if (isRecord(pending) && typeof pending.confirmationId === 'string') {
                capturedPendingId = pending.confirmationId;
            }
            let receipts: ReturnType<typeof getApplicationToolReceipts> = [];
            if (hasApplicationToolReceiptContext(userMessage)) {
                receipts = getApplicationToolReceipts(userMessage);
            }
            const calls = getProviderCallsForUserMessage(userMessage, (plan) => plan, receipts);
            return Promise.resolve(
                JSON.stringify(
                    calls.map((call) => {
                        if (call.name !== 'command.batch.propose') {
                            return call;
                        }
                        returnedRefinement = true;
                        return { ...call, arguments: { ...call.arguments, refines: predecessorId } };
                    })
                )
            );
        });

        const register = vi.spyOn(preparedStemImportResources, 'register');
        let registeredRunId: string | undefined;
        try {
            await sendChatMessage(IMPORT_CONTROL_PROMPT);
            expect(register).toHaveBeenCalledTimes(1);
            const registration = register.mock.calls[0]?.[0];
            registeredRunId = registration?.runId;
            expect(registration?.stems.map((stem) => stem.audioBufferId).sort()).toEqual(
                REPLACEMENT_SOURCE_NAMES.map((name) => `buffer-${name}`).sort()
            );
        } finally {
            register.mockRestore();
        }

        expect(capturedPendingId).toBe(predecessorId);
        expect(returnedRefinement).toBe(true);
        expect(getPendingActionConfirmation(predecessorId)).toMatchObject({
            status: 'cancelled',
            supersededBy: null,
        });
        expect(
            (pendingActionConfirmationStore.value?.confirmations ?? []).filter((item) => item.status === 'proposed')
        ).toEqual([]);
        expect(trackStore.value?.tracks).toEqual(originalTracks);
        expect(
            mocks.releasePreviewAudioBuffer.mock.calls
                .map(([audioBufferId]) => audioBufferId)
                .filter((audioBufferId) => REPLACEMENT_SOURCE_NAMES.some((name) => audioBufferId === `buffer-${name}`))
                .sort()
        ).toEqual(REPLACEMENT_SOURCE_NAMES.map((name) => `buffer-${name}`).sort());
        for (const name of REPLACEMENT_SOURCE_NAMES) {
            expect(
                mocks.prepareDurableCleanupRecovery.mock.calls.some(([, bindings]) =>
                    bindings.some(
                        (binding: { leaseId: string; expectedHash: string }) =>
                            binding.leaseId === `lease-${name}` && binding.expectedHash === `hash-${name}`
                    )
                )
            ).toBe(true);
            expect(mocks.completeDurableCleanupRecovery).toHaveBeenCalledWith(`stem-cleanup:["lease-${name}"]`);
        }
        const refinementRun = agentRunStore.value?.runs.find((run) => run.runId === registeredRunId);
        expect(refinementRun?.runId).not.toBe(predecessorRunId);
        expect(refinementRun && !priorRunIds.has(refinementRun.runId)).toBe(true);
        expect(refinementRun).toMatchObject({
            phase: 'failed',
            temporaryAssets: [],
        });
        expect(agentRunLifecycle.get(predecessorRunId!)?.phase).toBe('cancelled');
        expect(chatStore.value?.messages.findLast((message) => message.role === 'assistant')?.error).toContain(
            'The proposal this request refines is no longer pending'
        );
    });

    it('asks for reapproval instead of discarding a stale proposal, keeping prepared resources and the locally added track intact until the second confirm commits', async () => {
        const originalTracks = structuredClone(trackStore.value?.tracks ?? []);
        await sendChatMessage(IMPORT_CONTROL_PROMPT);
        const confirmation = getPendingActionConfirmation(confirmationId());
        await executeAppAction(
            { type: 'addTrack', payload: { id: 'track-collaborator', name: 'Collaborator', kind: 'audio' } },
            { skipUndo: true }
        );

        // The stem-import plan targets no existing object (getStemImportPlanScope reports
        // targetIds: []), so a brand new, locally added track is a non-overlapping edit: the
        // proposal is revalidated and rebound rather than discarded, and its prepared resources
        // stay held.
        const firstConfirm = await confirmPendingChatActions({ confirmationId: confirmation!.id });
        expect(firstConfirm).toMatchObject({
            status: 'reapproval_required',
            divergence: { kind: 'non-overlapping' },
        });
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['track-guide', 'track-collaborator']);
        expect(mocks.releasePreviewAudioBuffer).not.toHaveBeenCalled();
        expect(getPendingActionConfirmation(confirmation!.id)?.status).toBe('proposed');
        expect(undoStore.value?.past).toHaveLength(0);

        const secondConfirm = await confirmPendingChatActions({ confirmationId: confirmation!.id });
        expect(secondConfirm).toEqual({ status: 'executed' });

        expect(mocks.promoteDurableStagedAsset).toHaveBeenCalledTimes(6);
        expect(mocks.completeDurablePromotionRecovery).toHaveBeenCalledOnce();
        const committedTracks = trackStore.value?.tracks ?? [];
        expect(committedTracks.find((track) => track.id === 'track-collaborator')).toMatchObject({
            name: 'Collaborator',
        });
        expect(committedTracks.find((track) => track.id === 'track-guide')).toEqual(originalTracks[0]);
        expect(committedTracks.some((track) => track.name === 'Kick')).toBe(true);
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it('asks for reapproval when an unrelated collaborator edit lands through a sync', async () => {
        await sendChatMessage(IMPORT_CONTROL_PROMPT);
        const confirmation = getPendingActionConfirmation(confirmationId());

        flushAutomergeStorageWrites();
        const currentDoc = getCrdtDoc<{ tracks: { tracks: Track[] } }>(DOC_PREFIX_ROOT);
        if (!currentDoc) {
            throw new TypeError('Expected a loaded root document');
        }
        const syncedDoc = change(currentDoc, (draft) => {
            draft.tracks.tracks.push(createTrack('track-collaborator', 'Collaborator'));
        });
        replaceCrdtDocInLineage({ id: DOC_PREFIX_ROOT, doc: syncedDoc });
        trackStore.hydrate();

        const confirmResult = await confirmPendingChatActions({ confirmationId: confirmation!.id });

        expect(confirmResult).toMatchObject({
            status: 'reapproval_required',
            divergence: { kind: 'non-overlapping' },
        });
        expect(trackStore.value?.tracks.map((track) => track.id)).toContain('track-collaborator');
        expect(undoStore.value?.past).toHaveLength(0);
        expect(mocks.releasePreviewAudioBuffer).not.toHaveBeenCalled();
    });

    // replaceCrdtDoc moves the identity epoch the way the branch routes do; this case
    // observes the epoch gate at the divergence inspection.
    it('still hard-invalidates when the document identity moves under a pending proposal', async () => {
        await sendChatMessage(IMPORT_CONTROL_PROMPT);
        const confirmation = getPendingActionConfirmation(confirmationId());

        flushAutomergeStorageWrites();
        const currentDoc = getCrdtDoc<{ tracks: { tracks: Track[] } }>(DOC_PREFIX_ROOT);
        if (!currentDoc) {
            throw new TypeError('Expected a loaded root document');
        }
        const syncedDoc = change(currentDoc, (draft) => {
            draft.tracks.tracks.push(createTrack('track-collaborator', 'Collaborator'));
        });
        replaceCrdtDoc({ id: DOC_PREFIX_ROOT, doc: syncedDoc });
        trackStore.hydrate();

        const confirmResult = await confirmPendingChatActions({ confirmationId: confirmation!.id });

        expect(confirmResult).toMatchObject({
            status: 'invalidated',
            divergence: { kind: 'ambiguous-same-object' },
        });
        expect(trackStore.value?.tracks.map((track) => track.id)).toContain('track-collaborator');
        expect(undoStore.value?.past).toHaveLength(0);
        expectPreparedStemResourcesReleased(1);
    });

    it('keeps grouped undo retryable when a collaborator changes an imported track', async () => {
        await sendChatMessage(IMPORT_CONTROL_PROMPT);
        const confirmation = getPendingActionConfirmation(confirmationId());
        await confirmPendingChatActions({ confirmationId: confirmation!.id });
        const committedTracks = structuredClone(trackStore.value?.tracks ?? []);
        const kick = committedTracks.find((track) => track.name === 'Kick');
        const collaboratorTracks = committedTracks.map((track) =>
            track.id === kick?.id ? { ...track, gain: 0.42 } : track
        );
        trackStore.set({ ...trackStore.value!, tracks: collaboratorTracks });

        await undo();

        expect(trackStore.value?.tracks).toEqual(collaboratorTracks);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(0);

        trackStore.set({ ...trackStore.value!, tracks: committedTracks });
        await undo();
        expect(trackStore.value?.tracks).toEqual([createTrack('track-guide', 'Guide Mix')]);
        expect(undoStore.value?.future).toHaveLength(1);
    });

    it('keeps grouped redo retryable when a collaborator reuses an imported track identity', async () => {
        await sendChatMessage(IMPORT_CONTROL_PROMPT);
        const confirmation = getPendingActionConfirmation(confirmationId());
        const action = confirmation?.actions[0];
        if (!confirmation || action?.type !== 'importStemSet') {
            throw new TypeError('Expected materialized stem import action');
        }
        await confirmPendingChatActions({ confirmationId: confirmation.id });
        await undo();
        const reusedId = action.payload.stems[0]!.trackId;
        await executeAppAction(
            { type: 'addTrack', payload: { id: reusedId, name: 'Collaborator Stem', kind: 'audio' } },
            { skipUndo: true }
        );
        const beforeRedo = structuredClone(trackStore.value?.tracks ?? []);

        await redo();

        expect(trackStore.value?.tracks).toEqual(beforeRedo);
        expect(trackStore.value?.tracks.some((track) => track.id === action.payload.folderId)).toBe(false);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(1);
    });

    it('does not consume redo when a collaborator reuses every generated track identity with different state', async () => {
        await sendChatMessage(IMPORT_CONTROL_PROMPT);
        const confirmation = getPendingActionConfirmation(confirmationId());
        const action = confirmation?.actions[0];
        if (!confirmation || action?.type !== 'importStemSet') {
            throw new TypeError('Expected materialized stem import action');
        }
        await confirmPendingChatActions({ confirmationId: confirmation.id });
        await undo();
        const reused = [action.payload.folderId, ...action.payload.stems.map((stem) => stem.trackId)].map((id, index) =>
            createTrack(id, `Collaborator ${String(index)}`)
        );
        trackStore.set({ ...trackStore.value!, tracks: [createTrack('track-guide', 'Guide Mix'), ...reused] });
        const beforeRedo = structuredClone(trackStore.value?.tracks ?? []);

        await redo();

        expect(trackStore.value?.tracks).toEqual(beforeRedo);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(1);
    });

    it('reconciles a transient live-strip projection failure after the atomic project commit', async () => {
        mocks.initializeTrackStripFromSnapshot.mockImplementationOnce(() => {
            throw new Error('transient strip projection failure');
        });
        await sendChatMessage(IMPORT_CONTROL_PROMPT);
        const confirmation = getPendingActionConfirmation(confirmationId());

        await expect(confirmPendingChatActions({ confirmationId: confirmation!.id })).resolves.toEqual({
            status: 'executed',
        });

        expect(trackStore.value?.tracks).toHaveLength(8);
        expect(mocks.initializeTrackStripFromSnapshot).toHaveBeenCalledTimes(STEM_SOURCE_NAMES.length + 1);
        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).not.toContain('manual repair required');
    });

    it('cleans staged resources when Command rejects unexpectedly before a status result', async () => {
        await sendChatMessage(IMPORT_CONTROL_PROMPT);
        const confirmation = getPendingActionConfirmation(confirmationId());
        mocks.executeBatchError.value = new Error('unexpected command rejection');

        await expect(confirmPendingChatActions({ confirmationId: confirmation!.id })).resolves.toEqual({
            status: 'failed',
            reason: 'unexpected command rejection',
        });

        expect(mocks.releasePreviewAudioBuffer).toHaveBeenCalledTimes(6);
        expect(mocks.completeDurableCleanupRecovery).toHaveBeenCalledOnce();
        expect(trackStore.value?.tracks).toEqual([createTrack('track-guide', 'Guide Mix')]);
    });

    it('reports persistent live-strip projection failure as committed with a manual-repair warning', async () => {
        mocks.initializeTrackStripFromSnapshot.mockImplementation(() => {
            throw new Error('persistent strip projection failure');
        });
        await sendChatMessage(IMPORT_CONTROL_PROMPT);
        const confirmation = getPendingActionConfirmation(confirmationId());

        const result = await confirmPendingChatActions({ confirmationId: confirmation!.id });

        // handleImportStemSet declares postCommitEffect remediation 'manual-repair' for this
        // failure, and createCommittedEffectFailureResult derives the matching continuation.
        expect(result).toMatchObject({
            status: 'failed',
            durableCommit: true,
            effects: [
                expect.objectContaining({
                    kind: 'external-effect',
                    operation: 'importStemSet',
                    remediation: 'manual-repair',
                    state: 'pending',
                }),
            ],
            continuation: {
                authority: 'authoritative-collaboration-host',
                idempotency: 'project-checkpoint',
                kind: 'manual-repair',
            },
        });

        expect(trackStore.value?.tracks).toHaveLength(8);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(mocks.initializeTrackStripFromSnapshot).toHaveBeenCalledTimes(STEM_SOURCE_NAMES.length * 2);
        expect(getPendingActionConfirmation(confirmation!.id)).toMatchObject({ status: 'failed' });
        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain('The project change is durably committed');
        expect(receipt?.content).toContain('At least one external effect remains pending');
        expect(receipt?.content.toLowerCase()).toContain('manual repair required');
        expect(receipt?.content).toContain('Use the retained manual-repair guidance');
        expect(receipt?.content).toContain('the project mutation will not replay');
        expect(receipt?.error).toContain('persistent strip projection failure');
    });
});
