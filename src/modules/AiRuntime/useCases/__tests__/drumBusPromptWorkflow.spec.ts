import { afterEach, beforeEach, describe, expect, it, type MockInstance, onTestFinished, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import {
    captureAgentProjectInspectionState,
    captureCommandBatchPreflightState,
} from '#/app/captureCommandBatchPreflightState';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import {
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { markerStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, runtimeGraphTopology, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import * as audioEngineUseCases from '#/modules/AudioEngine/useCases';
import {
    clearAgentSectionRenderArtifacts,
    getAgentSectionRenderArtifacts,
    getAudioRenderingHandlers,
    retryAgentProjectSectionRenders,
} from '#/modules/AudioRendering/useCases';
import * as collaborationPorts from '#/modules/Collaboration/ports';
import * as collaborationUseCases from '#/modules/Collaboration/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    commandBatchPreflightPort,
    commandProjectDivergencePort,
    commandProjectRevisionPort,
    commandTrackDefaultsPort,
    configureCommandBatchIdempotency,
    getVersionedCommandBatchIdempotentReplay,
    parseVersionedCommandBatchEnvelope,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import * as crdtDocumentUseCases from '#/modules/CrdtDocument/useCases';
import {
    agentProjectInspectionPort,
    captureProjectRevision,
    inspectAgentProjectDivergence,
    projectRevisionMatchesLiveIgnoringSaveWrites,
    captureUnownedProjectMutations,
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { sidechainStore } from '#/modules/Routing/stores';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { type ToolSchema } from '../../models/ToolDefinitions';
import { cloudSession } from '../../repositories/cloudLlm/cloudSession';
import { generateWebLlmCompletion } from '../../repositories/webLlm/generateWebLlmCompletion';
import { replacePendingActionConfirmationForTest } from '../../stores/__tests__/pendingActionConfirmationStoreTestSupport';
import { readAgentRunState } from '../../stores/agentRunStore';
import { clearAiHistory } from '../../stores/aiActionHistoryStore';
import { chatStore } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    getPendingActionConfirmation,
    proposePendingActionConfirmation,
    type PendingAppActionConfirmation,
} from '../../stores/pendingActionConfirmationStore';
import { selectAgentRunPendingEffectRecoveries } from '../../stores/selectAgentRunPendingEffectRecoveries';
import { confirmationAdmission } from '../agentRequestOrchestration/resolveConfirmationAdmission';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { getAgentApprovalView } from '../getAgentApprovalView';
import * as getProjectContextModule from '../getProjectContext';
import { getProjectContext } from '../getProjectContext';
import * as inference from '../llmOrchestration/inference';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { sendChatMessage as sendChatMessageUseCase } from '../sendChatMessage';
import { getDrumRenderComparisonPromptScope } from '../workflowScopes/getDrumRenderComparisonPromptScope';

import { AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON } from './aiWorkflowCommandPreflightFixture';
import { advertisedAnswerSchema, readLocalPromptTool } from './answerWireFixture';
import { type ScriptedTurn } from './highLevelIntentWorkflowFixture';
import { literalMetricIntakeTurn, readMetricPublication } from './metricGoalWorkflowFixture';
import { withWorkflowCapabilitySelection } from './workflowCapabilitySelectionFixture';

// The divergence classifier answers an ambiguous divergence when its project inspection fails.
function failProjectInspection(): never {
    throw new Error('Project inspection is unavailable.');
}

beforeEach(() => {
    fillCommandRegisteredPorts();
});

registerDeviceEnginePorts();

const PROMPT = 'Create a Drum Bus and route Kick, Snare, and Hats into it, leaving Parallel Compression unchanged.';
const MF01_PROMPT = 'Route every drum track except the parallel-compression return into the Drum Bus.';
const MF01_PARAPHRASE =
    'Send the complete drum kit to the existing Drum Bus, but leave its parallel compression return routed as it is.';
const MF06_PROMPT = 'Create a sidechain from the kick to every bass compressor that supports sidechain input.';
const EX06_PROMPT = 'Reduce kick/bass masking without replacing either basic sound.';
// The routing/Undo control makes no claim that a sidechain proves reduced masking.
const EX06_ROUTING_CONTROL_PROMPT = MF06_PROMPT;
const EX11_PROMPT =
    'Create a Drum Bus for Kick, Snare, and Hats, create a parallel-compression bus fed post-fader from the Drum Bus at -12 dB, keep Drum Room routed directly to Master, lower the parallel-compression bus by 1.5 dB, and render Verse One and Chorus One for comparison.';

const fixtureStorageOwners = vi.hoisted(() => new Map<string, { flushPendingUnscopedWrite(): void }>());

vi.mock('#/infra/store/storage/createAutomergeStorage', async (importOriginal) => {
    const original = await importOriginal<typeof import('#/infra/store/storage/createAutomergeStorage')>();
    return {
        ...original,
        createAutomergeStorage: (...args: Parameters<typeof original.createAutomergeStorage>) => {
            const storage = original.createAutomergeStorage(...args);
            fixtureStorageOwners.set(`${args[0]}:${args[1]}`, storage);
            return storage;
        },
    };
});

function flushFixtureStorageOwner(key: string): void {
    const storage = fixtureStorageOwners.get(`root:${key}`);
    if (!storage) {
        throw new Error(`Expected fixture-owned ${key} storage adapter`);
    }
    storage.flushPendingUnscopedWrite();
}

function settleFixtureProjectWrites(): void {
    for (const key of ['tracks', 'markers', 'sidechainRoutes', 'adjustmentLayers']) {
        flushFixtureStorageOwner(key);
    }
}

function holdAnimationFramesUntilTestFinishes(): void {
    const scheduledFrames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const requestAnimationFrameSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
        const frameId = nextFrameId++;
        scheduledFrames.set(frameId, callback);
        return frameId;
    });
    const cancelAnimationFrameSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((frameId) => {
        scheduledFrames.delete(frameId);
    });
    onTestFinished(() => {
        requestAnimationFrameSpy.mockRestore();
        cancelAnimationFrameSpy.mockRestore();
        scheduledFrames.clear();
    });
}

function sendChatMessage(prompt: string) {
    settleFixtureProjectWrites();
    return sendChatMessageUseCase(prompt);
}

function deferNextIdempotencyLookup(): { lookupStarted: Promise<void>; releaseLookup: () => void } {
    let releaseLookup = (): void => undefined;
    let reportLookupStarted = (): void => undefined;
    const lookupGate = new Promise<void>((resolve) => {
        releaseLookup = resolve;
    });
    const lookupStarted = new Promise<void>((resolve) => {
        reportLookupStarted = resolve;
    });
    vi.stubGlobal('navigator', {
        ...navigator,
        locks: {
            request: (_name: string, _options: LockOptions, task: () => unknown) => {
                reportLookupStarted();
                return lookupGate.then(task);
            },
        },
    });
    return { lookupStarted, releaseLookup };
}

const providerPlan = [
    { name: 'createBus', arguments: { name: 'Drum Bus', binding: 'drum-bus' } },
    { name: 'setTrackOutput', arguments: { trackId: 'track-kick', outputId: '$drum-bus' } },
    { name: 'setTrackOutput', arguments: { trackId: 'track-snare', outputId: '$drum-bus' } },
    { name: 'setTrackOutput', arguments: { trackId: 'track-hats', outputId: '$drum-bus' } },
] as const;

const mf01ProviderPlan = [
    { name: 'setTrackOutput', arguments: { trackId: 'track-kick', outputId: 'bus-drums' } },
    { name: 'setTrackOutput', arguments: { trackId: 'track-snare', outputId: 'bus-drums' } },
    { name: 'setTrackOutput', arguments: { trackId: 'track-hats', outputId: 'bus-drums' } },
    { name: 'setTrackOutput', arguments: { trackId: 'track-room', outputId: 'bus-drums' } },
] as const;

const runtimeMocks = vi.hoisted(() => {
    const backend: { value: 'cloud' | 'webllm' } = { value: 'webllm' };
    return {
        backend,
        addDeviceToStrip: vi.fn(),
        clearReportedLatency: vi.fn(),
        fetch: vi.fn<typeof fetch>(),
        generateWebLlmCompletion: vi.fn<(systemPrompt: string, userMessage: string) => Promise<string>>(),
        getAllSidechainRoutes: vi.fn(() => []),
        removeDeviceFromStrip: vi.fn(),
        removeSend: vi.fn(),
        renderOffline: vi.fn(),
        resolveToasterPadBinding: vi.fn(() => null),
        setSend: vi.fn(),
        setTrackGain: vi.fn(),
        setTrackOutput: vi.fn(),
        unwireSidechainRoute: vi.fn(),
        wireSidechainRoute: vi.fn(),
    };
});

/**
 * `src/setupTests.ts`'s global `AudioContext` stub omits `createStereoPanner`
 * (and `currentTime`) because no other suite constructs a real `TrackNode`.
 * The MF-01 tests that prove routing reached the engine do, via `ensureTrackStrip`
 * → `createWebAudioEngine`'s `audioEngine` singleton, which binds to whatever
 * `AudioContext` is global the moment this file's `#/modules/AudioEngine/useCases`
 * import first resolves. `vi.hoisted` runs before that import, so augmenting the
 * global here (never touching `src/setupTests.ts`) is the only place this file
 * can still reach: build on the existing stub's object rather than replace it,
 * so every other stubbed method keeps its already-correct behaviour.
 */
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
    function AudioContextWithStereoPanner(this: unknown, options?: AudioContextOptions) {
        const base = new (
            OriginalAudioContext as unknown as new (opts?: AudioContextOptions) => Record<string, unknown>
        )(options);
        const context: Record<string, unknown> = Object.assign(base, {
            currentTime: 0,
            createStereoPanner: () => ({
                pan: createAudioParam(0),
                connect: (dest: unknown) => dest,
                disconnect: () => undefined,
            }),
            // Every real AudioNode carries `context`: the compressor's Auto Makeup
            // canceller builds its probe, scale and shaper from it.
            createDynamicsCompressor: () => ({
                context,
                threshold: createAudioParam(-24),
                knee: createAudioParam(30),
                ratio: createAudioParam(12),
                attack: createAudioParam(0.003),
                release: createAudioParam(0.25),
                reduction: 0,
                connect: (dest: unknown) => dest,
                disconnect: () => undefined,
            }),
            createConstantSource: () => ({
                offset: createAudioParam(1),
                start: () => undefined,
                stop: () => undefined,
                connect: (dest: unknown) => dest,
                disconnect: () => undefined,
            }),
            createWaveShaper: () => ({
                curve: null,
                connect: (dest: unknown) => dest,
                disconnect: () => undefined,
            }),
        });
        return context;
    }
    globalThis.AudioContext = AudioContextWithStereoPanner as unknown as typeof AudioContext;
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

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    addDeviceToStrip: runtimeMocks.addDeviceToStrip,
    clearReportedLatency: runtimeMocks.clearReportedLatency,
    // `ensureTrackStrip` and `applyRuntimeGraphDelta` stay real: the MF-01
    // routing-reached-the-engine tests exercise setTrackOutput's actual
    // non-pad-bound seam (see `finalizeRuntimeEffect` in
    // `Arrangement/useCases/toggleTrackState/setTrackOutput.ts`), which calls
    // `applyRuntimeGraphDelta` against strips `ensureTrackStrip` registers.
    removeDeviceFromStrip: runtimeMocks.removeDeviceFromStrip,
    renderOffline: runtimeMocks.renderOffline,
    resolveToasterPadBinding: runtimeMocks.resolveToasterPadBinding,
    setTrackGain: runtimeMocks.setTrackGain,
    setTrackOutput: runtimeMocks.setTrackOutput,
    unwireSidechainRoute: runtimeMocks.unwireSidechainRoute,
    wireSidechainRoute: runtimeMocks.wireSidechainRoute,
}));

vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    getAllSidechainRoutes: runtimeMocks.getAllSidechainRoutes,
    removeSend: runtimeMocks.removeSend,
    setSend: runtimeMocks.setSend,
}));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function createTrack(id: string, name: string, kind: Track['kind'] = 'audio'): Track {
    return {
        id,
        name,
        kind,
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

function createTestAudioBuffer(sampleRate = 44_100): AudioBuffer {
    const channelData = new Float32Array(sampleRate);
    return {
        copyFromChannel(destination: Float32Array, _channelNumber: number, bufferOffset = 0) {
            destination.set(channelData.subarray(bufferOffset, bufferOffset + destination.length));
        },
        copyToChannel(source: Float32Array, _channelNumber: number, bufferOffset = 0) {
            channelData.set(source, bufferOffset);
        },
        duration: 1,
        getChannelData: () => channelData,
        length: channelData.length,
        numberOfChannels: 2,
        sampleRate,
    };
}

function getTrack(id: string): Track {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === id);
    if (!track) {
        throw new Error(`Expected track ${id}`);
    }
    return track;
}

/**
 * `applyRuntimeGraphDelta` (the real, unmocked seam `setTrackOutput.ts` uses for
 * ordinary, non-pad-bound routing) only accepts a `set-track-output` delta once
 * both the source and destination already have a live engine strip — see
 * `createWebAudioEngine.ts`'s `trackNodes.get`/`matchesRuntimeGraphNode` checks.
 * This fixture creates tracks by writing `trackStore` directly, bypassing
 * whatever reactive plumbing normally calls `ensureTrackStrip` for a
 * project-owned track, so a test that needs the real engine to actually accept
 * the route must register those strips itself first.
 */
function ensureRealTrackStrips(trackIds: readonly string[]): void {
    for (const trackId of trackIds) {
        audioEngineUseCases.ensureTrackStrip(trackId);
    }
}

type SetTrackOutputEngineCall = { sourceId: string; targetId: string; result: unknown };
type RuntimeGraphDeltaSpy = MockInstance<typeof audioEngineUseCases.applyRuntimeGraphDelta>;

/**
 * Reduces an `applyRuntimeGraphDelta` spy down to the `set-track-output`
 * deltas it observed, pairing each with the result the (real) engine
 * returned, so a test can prove routing both reached the engine and was
 * accepted by it, not merely attempted.
 */
function getSetTrackOutputEngineCalls(spy: RuntimeGraphDeltaSpy): SetTrackOutputEngineCall[] {
    return spy.mock.calls.flatMap((call, index) => {
        const delta = call[0];
        if (!isRecord(delta) || delta.command !== 'set-track-output' || !Array.isArray(delta.edges)) {
            return [];
        }
        const edge = delta.edges[0];
        if (!isRecord(edge) || typeof edge.sourceId !== 'string' || typeof edge.targetId !== 'string') {
            return [];
        }
        return [{ sourceId: edge.sourceId, targetId: edge.targetId, result: spy.mock.results[index]?.value }];
    });
}

function setMf01Project(overrides: Partial<Record<string, (track: Track) => Track>> = {}): void {
    const tracks = [
        createTrack('track-kick', 'Kick'),
        createTrack('track-snare', 'Snare'),
        createTrack('track-hats', 'Hats'),
        createTrack('track-room', 'Drum Room'),
        createTrack('track-parallel', 'Parallel Compression Return'),
        createTrack('track-bass', 'Bass DI'),
        createTrack('bus-drums', 'Drum Bus', 'bus'),
    ].map((track) => overrides[track.id]?.(track) ?? track);
    trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
}

function getHostedRequestBody(): string {
    const body = runtimeMocks.fetch.mock.calls[0]?.[1]?.body;
    if (typeof body !== 'string') {
        throw new TypeError('Expected one hosted provider request body');
    }
    return body;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getHostedUserMessage(requestBody: string): string {
    const request: unknown = JSON.parse(requestBody);
    if (!isRecord(request) || !Array.isArray(request.messages)) {
        throw new TypeError('Expected hosted provider messages');
    }
    for (const message of request.messages) {
        if (isRecord(message) && message.role === 'user' && typeof message.content === 'string') {
            return message.content;
        }
    }
    throw new TypeError('Expected one hosted provider user message');
}

/**
 * `buildAgentContext` composes the planning message as labelled sections, each
 * one line of JSON under a `section_name:` line. This reads one of them.
 */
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

/**
 * The application-owned capability data and the revision it is bound to, as the
 * provider actually receives them: capabilities ride in `capability_schemas`
 * under `availableCapabilities`, itself a serialized string, and the revision
 * in `revision_and_selection`.
 */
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

/**
 * Argument names that `compileVersionedCommandBatchEnvelope`'s scope derivation
 * (`getScopeTargetIds` / `getVersionedCommandTargetReferences`) treats as stable
 * target references for each action type used by this fixture file. `planAgentRun`
 * compares scopes by sorted membership, so declaration order here does not need
 * to match the application's own `parameters.properties` order. An argument
 * belongs in this mirror exactly when the action's registry `targetRules` names
 * it, whatever kind of object that argument identifies — track, bus or device.
 * `addSidechainRoute`'s `targetDeviceId` is a `sidechain-capable-device` target
 * rule, so the compiled scope carries the device beside the two tracks and a
 * fixture omitting it declares a short scope that `planAgentRun` rejects as
 * scope omission. `renderProjectSections` has no target rules at all, which is
 * why it has no entry here.
 */
const SCOPE_TARGET_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
    setTrackOutput: ['trackId', 'outputId'],
    addSidechainRoute: ['sourceTrackId', 'targetTrackId', 'targetDeviceId'],
    addDevice: ['trackId'],
    addSend: ['trackId', 'busId'],
    setTrackGain: ['trackId'],
};

/**
 * Mirrors the application-owned `commandBatch.authority.scope` the runtime
 * actually compiles from a command batch, so a fixture's declared `plan.scope`
 * can satisfy `planAgentRun`'s exact-match check. A `$binding` reference to a
 * bus created earlier in the same batch is always skipped here: the provider
 * cannot know that bus's application-assigned id (`crypto.randomUUID()` runs
 * only after the provider's response is already fixed), and `planAgentRun`
 * excludes every such application-assigned target id from both sides of the
 * comparison for the same reason.
 *
 * `extraTargetIds` covers stable references the compiled envelope picks up
 * from bridging-added guard payloads (e.g. `createBus`'s `expectedTrackOutputs`,
 * which is never part of the provider's own `createBus` call but still
 * contributes its `outputId` to `scope.targetIds` because the argument path
 * contains "Track"). A capability-grounded fixture can still declare these
 * correctly because it already reads the same capability data the guard was
 * built from (e.g. `capability.room.currentOutputId`).
 */
type ScopeRange = { startBeat: number; endBeat: number };

function computeGroundedPlanScope(
    commands: readonly { name: string; arguments: Record<string, unknown> }[],
    protectedTargetIds: readonly string[] = [],
    extraTargetIds: readonly string[] = [],
    extraTargetRanges: readonly ScopeRange[] = []
): { targetIds: string[]; targetRanges: ScopeRange[]; protectedTargetIds: string[]; protectedRanges: [] } {
    const protectedSet = new Set(protectedTargetIds);
    const targetIds = new Set<string>();
    for (const command of commands) {
        for (const argumentName of SCOPE_TARGET_ARGUMENTS[command.name] ?? []) {
            const value = command.arguments[argumentName];
            if (typeof value === 'string' && !value.startsWith('$') && !protectedSet.has(value)) {
                targetIds.add(value);
            }
        }
    }
    for (const extraTargetId of extraTargetIds) {
        if (!protectedSet.has(extraTargetId)) {
            targetIds.add(extraTargetId);
        }
    }
    return {
        targetIds: [...targetIds],
        targetRanges: [...extraTargetRanges],
        protectedTargetIds: [...protectedSet],
        protectedRanges: [],
    };
}

/**
 * The provider may no longer call domain actions directly: an ordered action
 * batch is proposed through one `command.batch.propose` call whose `commands`
 * carries the ordered domain calls. This wraps a fixture's plan the way a
 * conforming provider response must, including the `plan` semantic proposal
 * `extractAgentPlanProposal` requires and `planAgentRun` scope-checks against
 * the application's own computed authority.
 */
function asCommandBatchProposal(
    plan: readonly { name: string; arguments: Record<string, unknown> }[],
    protectedTargetIds: readonly string[] = [],
    extraTargetIds: readonly string[] = [],
    extraTargetRanges: readonly ScopeRange[] = []
): Array<{ name: string; arguments: Record<string, unknown> }> {
    const capabilityIds = [...new Set(plan.map((call) => call.name))];
    return [
        {
            name: 'command.batch.propose',
            arguments: {
                commands: plan.map((call) => ({ name: call.name, arguments: call.arguments })),
                plan: {
                    semantic: { classification: 'simple', uncertainty: [] },
                    objective: 'Execute the grounded command batch.',
                    constraints: [],
                    scope: computeGroundedPlanScope(plan, protectedTargetIds, extraTargetIds, extraTargetRanges),
                    capabilityIds,
                    assetIds: [],
                    alternatives: [],
                    validationStrategy: ['Validate the grounded command batch.'],
                    stoppingConditions: ['Stop if application validation fails.'],
                },
            },
        },
    ];
}

/**
 * A `command.batch.propose` call is only accepted once its command names were
 * disclosed by a prior `agent.catalog.discover` turn (`runApplicationOwnedToolLoop`
 * mixes reads and terminal calls in separate turns). This derives the discovery
 * request's `names` from a fixture's eventual final calls.
 */
function catalogDiscoveryPlan(
    finalCalls: readonly { name: string; arguments: Record<string, unknown> }[]
): Array<{ name: string; arguments: Record<string, unknown> }> {
    const names = getExpectedCatalogCommandNames(finalCalls);
    return [{ name: 'agent.catalog.discover', arguments: { category: 'command', names } }];
}

function getExpectedCatalogCommandNames(
    finalCalls: readonly { name: string; arguments: Record<string, unknown> }[]
): string[] {
    const domainNames = finalCalls.flatMap((call) => {
        if (call.name === 'selectWorkflowCapability') {
            return [];
        }
        if (call.name === 'command.batch.propose') {
            const commands = call.arguments.commands;
            return Array.isArray(commands)
                ? commands.flatMap((command) =>
                      isRecord(command) && typeof command.name === 'string' ? [command.name] : []
                  )
                : [];
        }
        return [call.name];
    });
    return [...new Set(domainNames)];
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

function assertDiscoveredCommandSchemas(
    receipts: readonly unknown[],
    finalCalls: readonly { name: string; arguments: Record<string, unknown> }[]
): void {
    const discoveryReceipt = receipts.find(
        (receipt) => isRecord(receipt) && receipt.toolName === 'agent.catalog.discover'
    );
    if (
        !isRecord(discoveryReceipt) ||
        discoveryReceipt.status !== 'success' ||
        discoveryReceipt.turn !== 2 ||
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

/**
 * Intake, command discovery, then the proposal use the production tool loop.
 *
 * `planningRounds` sizes the fixture for the bounded correction loop: one
 * correction attempt repeats the intake, so a case that exercises a
 * rejected-then-retried plan admits `planningRounds: 2` (six provider turns)
 * instead of failing the fixture on the correction round's first turn.
 */
function createTurnTrackedWebLlmResponder(
    buildFinalCalls: (userMessage: string) => Array<{ name: string; arguments: Record<string, unknown> }>,
    { planningRounds = 1, intake = literalMetricIntakeTurn }: { planningRounds?: number; intake?: ScriptedTurn } = {}
): (systemPrompt: string, userMessage: string) => Promise<string> {
    let turn = 0;
    const turnsPerRound = intake === maskingMetricIntake ? 4 : 3;
    const maxTurns = planningRounds * turnsPerRound;
    return (systemPrompt, userMessage) => {
        turn += 1;
        if (turn > maxTurns) {
            throw new Error(`Expected at most ${maxTurns} WebLLM provider turns`);
        }
        const phase = (turn - 1) % turnsPerRound;
        if (phase === 3) {
            return Promise.resolve(
                JSON.stringify([
                    {
                        name: 'analysis.measure',
                        arguments: { scope: { kind: 'master' }, range: { sectionId: 'missing-section' } },
                    },
                ])
            );
        }
        if (phase === 0) {
            return Promise.resolve(JSON.stringify(intake(userMessage, systemPrompt)));
        }
        const finalCalls = buildFinalCalls(userMessage);
        if (phase === 1) {
            return Promise.resolve(JSON.stringify(catalogDiscoveryPlan(finalCalls)));
        }
        assertDiscoveredCommandSchemas(getApplicationToolReceipts(userMessage), finalCalls);
        const response = finalCalls;
        return Promise.resolve(JSON.stringify(response));
    };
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

/** The hosted-provider equivalent of {@link createTurnTrackedWebLlmResponder}. */
function createTurnTrackedHostedResponder(
    buildFinalCalls: (userMessage: string) => Array<{ name: string; arguments: Record<string, unknown> }>,
    intake: ScriptedTurn = literalMetricIntakeTurn,
    planningRounds = 1
): (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch> {
    let turn = 0;
    const turnsPerRound = intake === maskingMetricIntake ? 4 : 3;
    const maxTurns = planningRounds * turnsPerRound;
    return (_input, init) => {
        if (typeof init?.body !== 'string') {
            throw new TypeError('Expected hosted provider request body');
        }
        turn += 1;
        if (turn > maxTurns) {
            throw new Error(`Expected at most ${maxTurns} hosted provider turns`);
        }
        const userMessage = getHostedUserMessage(init.body);
        const phase = (turn - 1) % turnsPerRound;
        if (phase === 0) {
            const request = JSON.parse(init.body) as { tools: ToolSchema[] };
            return Promise.resolve(toolCallsResponse(intake(userMessage, request.tools)));
        }
        if (phase === 3) {
            return Promise.resolve(
                toolCallsResponse([
                    {
                        name: 'analysis.measure',
                        arguments: { scope: { kind: 'master' }, range: { sectionId: 'missing-section' } },
                    },
                ])
            );
        }
        const finalCalls = buildFinalCalls(userMessage);
        if (phase === 1) {
            return Promise.resolve(toolCallsResponse(catalogDiscoveryPlan(finalCalls)));
        }
        assertDiscoveredCommandSchemas(getReplayedToolReceipts(init.body), finalCalls);
        return Promise.resolve(toolCallsResponse(finalCalls));
    };
}

function createEx11ProviderPlanFromUserMessage(userMessage: string) {
    const context = getProviderContext(userMessage);
    const capability = context.drumRenderComparisonCapability;
    if (
        !isRecord(capability) ||
        capability.baseRevision !== context.projectRevision ||
        !Array.isArray(capability.orderedToolPlan)
    ) {
        throw new TypeError('Expected revision-bound EX-11 capability');
    }
    return capability.orderedToolPlan.map((call) => {
        if (!isRecord(call) || typeof call.name !== 'string' || !isRecord(call.arguments)) {
            throw new TypeError('Expected complete EX-11 ordered provider plan');
        }
        return { name: call.name, arguments: call.arguments };
    });
}

/**
 * The EX-11 capability's `protectedObjects` is the application's own reason
 * those ids stay out of `scope.targetIds`; reading it back keeps the fixture's
 * declared `plan.scope` in step with whatever `getDrumRenderComparisonPromptScope`
 * actually protected (the room's direct-to-Master route, the bass track, ...).
 */
function getEx11ProtectedTargetIds(userMessage: string): string[] {
    const capability = getProviderContext(userMessage).drumRenderComparisonCapability;
    if (!isRecord(capability) || !Array.isArray(capability.protectedObjects)) {
        throw new TypeError('Expected EX-11 protected objects capability');
    }
    return capability.protectedObjects.map((object) => {
        if (!isRecord(object) || typeof object.id !== 'string') {
            throw new TypeError('Expected EX-11 protected object id');
        }
        return object.id;
    });
}

/**
 * `bridgeDrumRenderComparisonPlan` attaches an `expectedTrackOutputs` guard to
 * the drum bus's `createBus` action, verifying the room still routes to
 * `capability.room.currentOutputId`. That guard's argument path contains
 * "Track" (from `expectedTrackOutputs`), so the compiled envelope picks up its
 * `outputId` as a stable `scope.targetIds` entry even though the provider's own
 * `createBus` call never carries it. This reads the same `master` value back
 * out of the capability so the fixture's declared scope matches.
 */
function getEx11ExtraTargetIds(userMessage: string): string[] {
    const capability = getProviderContext(userMessage).drumRenderComparisonCapability;
    if (!isRecord(capability) || !isRecord(capability.room) || typeof capability.room.currentOutputId !== 'string') {
        throw new TypeError('Expected EX-11 room capability');
    }
    return [capability.room.currentOutputId];
}

/**
 * `bridgeDrumRenderComparisonPlan` attaches each render job's `startBeat`/
 * `endBeat` to the `renderProjectSections` command it compiles, even though the
 * provider's own call only carries `sectionIds`. Those nested beat fields
 * become the compiled envelope's `scope.targetRanges` (spanning every section),
 * so the fixture derives the same span from `capability.renderSections`, the
 * same data the guard was built from.
 */
function getEx11ExtraTargetRanges(userMessage: string): ScopeRange[] {
    const capability = getProviderContext(userMessage).drumRenderComparisonCapability;
    if (!isRecord(capability) || !Array.isArray(capability.renderSections) || capability.renderSections.length === 0) {
        throw new TypeError('Expected EX-11 render sections capability');
    }
    const beats = capability.renderSections.flatMap((section) => {
        if (!isRecord(section) || typeof section.startBeat !== 'number' || typeof section.endBeat !== 'number') {
            throw new TypeError('Expected EX-11 render section beats');
        }
        return [section.startBeat, section.endBeat];
    });
    return [{ startBeat: Math.min(...beats), endBeat: Math.max(...beats) }];
}

function useEx11WebLlmFixture(): void {
    runtimeMocks.generateWebLlmCompletion.mockImplementation(
        createTurnTrackedWebLlmResponder((userMessage) => [
            { name: 'selectWorkflowCapability', arguments: { capabilityId: 'drum-render-comparison' } },
            ...asCommandBatchProposal(
                createEx11ProviderPlanFromUserMessage(userMessage),
                getEx11ProtectedTargetIds(userMessage),
                getEx11ExtraTargetIds(userMessage),
                getEx11ExtraTargetRanges(userMessage)
            ),
        ])
    );
}

function useEx11HostedFixture(
    transformPlan: (plan: Array<{ name: string; arguments: Record<string, unknown> }>) => Array<{
        name: string;
        arguments: Record<string, unknown>;
    }> = (plan) => plan
): void {
    runtimeMocks.backend.value = 'cloud';
    runtimeMocks.fetch.mockImplementation(
        createTurnTrackedHostedResponder((userMessage) => {
            const plan = transformPlan(createEx11ProviderPlanFromUserMessage(userMessage));
            return [
                { name: 'selectWorkflowCapability', arguments: { capabilityId: 'drum-render-comparison' } },
                ...asCommandBatchProposal(
                    plan,
                    getEx11ProtectedTargetIds(userMessage),
                    getEx11ExtraTargetIds(userMessage),
                    getEx11ExtraTargetRanges(userMessage)
                ),
            ];
        })
    );
}

function setEx11Project(): void {
    const tracks = [
        createTrack('track-kick', 'Kick'),
        createTrack('track-snare', 'Snare'),
        createTrack('track-hats', 'Hats'),
        createTrack('track-room', 'Drum Room'),
        createTrack('track-bass', 'Bass DI'),
    ];
    trackStore.set({
        tracks,
        selectedTrackId: null,
        ghostClips: [],
    });
    flushFixtureStorageOwner('tracks');
    ensureRealTrackStrips(tracks.map((track) => track.id));
    markerStore.set({
        markers: [],
        sections: [
            { id: 'section-verse-one', name: 'Verse One', startBeat: 0, endBeat: 16, color: '#ffffff' },
            { id: 'section-chorus-one', name: 'Chorus One', startBeat: 16, endBeat: 48, color: '#ffffff' },
        ],
    });
}

function createMf01ProviderPlanFromUserMessage(userMessage: string) {
    const context = getProviderContext(userMessage);
    const capability = context.drumRoutingCapability;
    if (!isRecord(capability) || capability.actionType !== 'setTrackOutput') {
        throw new TypeError('Expected app-owned MF-01 capability');
    }
    if (typeof context.projectRevision !== 'string' || capability.baseRevision !== context.projectRevision) {
        throw new TypeError('Expected revision-bound MF-01 capability');
    }
    const allowedAction = capability.allowedAction;
    const bus = capability.bus;
    const candidateDrums = capability.candidateDrums;
    if (
        !isRecord(allowedAction) ||
        allowedAction.type !== 'setTrackOutput' ||
        !isRecord(bus) ||
        typeof bus.id !== 'string' ||
        !Array.isArray(candidateDrums) ||
        !Array.isArray(allowedAction.exactTargetIds) ||
        !allowedAction.exactTargetIds.every((trackId) => typeof trackId === 'string') ||
        typeof allowedAction.outputId !== 'string'
    ) {
        throw new TypeError('Expected exact MF-01 target and output capability');
    }
    const derivedTargetIds = candidateDrums.flatMap((candidate) => {
        if (
            !isRecord(candidate) ||
            typeof candidate.id !== 'string' ||
            typeof candidate.role !== 'string' ||
            typeof candidate.currentOutputId !== 'string' ||
            typeof candidate.locked !== 'boolean' ||
            typeof candidate.frozen !== 'boolean'
        ) {
            throw new TypeError('Expected role-evidenced MF-01 drum candidates');
        }
        return candidate.currentOutputId === bus.id ? [] : [candidate.id];
    });
    if (
        allowedAction.outputId !== bus.id ||
        JSON.stringify(allowedAction.exactTargetIds) !== JSON.stringify(derivedTargetIds)
    ) {
        throw new TypeError('Expected MF-01 allowed action to match projected drum candidates');
    }
    return derivedTargetIds.map((trackId) => ({
        name: 'setTrackOutput',
        arguments: { trackId, outputId: bus.id },
    }));
}

/**
 * The MF-01 capability's `protectedReturn` is the application's own reason the
 * parallel-compression return stays out of `scope.targetIds`; reading it back
 * out of the disclosed capability keeps the fixture's declared `plan.scope` in
 * step with whatever `getDrumRoutingPromptScope` actually protected.
 */
function getMf01ProtectedTargetIds(userMessage: string): string[] {
    const capability = getProviderContext(userMessage).drumRoutingCapability;
    if (!isRecord(capability) || !isRecord(capability.protectedReturn)) {
        throw new TypeError('Expected MF-01 protected return capability');
    }
    const id = capability.protectedReturn.id;
    if (typeof id !== 'string') {
        throw new TypeError('Expected MF-01 protected return id');
    }
    return [id];
}

function useMf01WebLlmFixture(): void {
    runtimeMocks.generateWebLlmCompletion.mockImplementation(
        createTurnTrackedWebLlmResponder((userMessage) =>
            withWorkflowCapabilitySelection(
                'drum-routing',
                asCommandBatchProposal(
                    createMf01ProviderPlanFromUserMessage(userMessage),
                    getMf01ProtectedTargetIds(userMessage)
                )
            )
        )
    );
}

function useMf01HostedFixture({ reverse = false }: { reverse?: boolean } = {}): void {
    runtimeMocks.fetch.mockImplementation(
        createTurnTrackedHostedResponder((userMessage) => {
            const plan = createMf01ProviderPlanFromUserMessage(userMessage);
            if (reverse) {
                plan.reverse();
            }
            return withWorkflowCapabilitySelection(
                'drum-routing',
                asCommandBatchProposal(plan, getMf01ProtectedTargetIds(userMessage))
            );
        })
    );
}

function setMf06Project(): void {
    const kick = createTrack('track-kick', 'Kick');
    const bassSynth = createTrack('track-bass-synth', 'Bass Synth');
    bassSynth.devices = [
        {
            id: 'device-bass-comp-a',
            name: 'Bass Compressor A',
            type: 'builtin-sidechain-compressor',
            bypassed: false,
            parameterValues: {},
        },
        {
            id: 'device-bass-comp-b',
            name: 'Bass Compressor B',
            type: 'builtin-sidechain-compressor',
            bypassed: false,
            parameterValues: {},
        },
        {
            id: 'device-bass-eq',
            name: 'Bass EQ',
            type: 'builtin-eq',
            bypassed: false,
            parameterValues: {},
        },
    ];
    const bassDi = createTrack('track-bass-di', 'Bass DI');
    bassDi.devices = [
        {
            id: 'device-bass-di-comp',
            name: 'Bass DI Compressor',
            type: 'builtin-sidechain-compressor',
            bypassed: false,
            parameterValues: {},
        },
    ];
    const guitar = createTrack('track-guitar', 'Guitar');
    guitar.devices = [
        {
            id: 'device-guitar-comp',
            name: 'Guitar Compressor',
            type: 'builtin-sidechain-compressor',
            bypassed: false,
            parameterValues: {},
        },
    ];
    trackStore.set({ tracks: [kick, bassSynth, bassDi, guitar], selectedTrackId: null, ghostClips: [] });
}

function renameMf06FirstBassCompressorInTrackStore(): void {
    trackStore.set({
        ...trackStore.value!,
        tracks: trackStore.value!.tracks.map((track) =>
            track.id === 'track-bass-synth'
                ? {
                      ...track,
                      devices: track.devices.map((device) =>
                          device.id === 'device-bass-comp-a'
                              ? { ...device, id: 'device-bass-comp-a-collaborator' }
                              : device
                      ),
                  }
                : track
        ),
    });
}

function createMf06ProviderPlanFromUserMessage(userMessage: string) {
    const context = getProviderContext(userMessage);
    const capability = context.sidechainRoutingCapability;
    if (!isRecord(capability) || capability.actionType !== 'addSidechainRoute') {
        throw new TypeError('Expected app-owned MF-06 capability');
    }
    if (typeof context.projectRevision !== 'string' || capability.baseRevision !== context.projectRevision) {
        throw new TypeError('Expected revision-bound MF-06 capability');
    }
    const allowedAction = capability.allowedAction;
    const targets = capability.targets;
    if (!isRecord(allowedAction) || !Array.isArray(allowedAction.exactRoutes) || !Array.isArray(targets)) {
        throw new TypeError('Expected exact MF-06 route capability');
    }
    const targetDeviceIds = new Set(
        targets.flatMap((target) => (isRecord(target) && typeof target.deviceId === 'string' ? [target.deviceId] : []))
    );
    return allowedAction.exactRoutes.map((route) => {
        if (
            !isRecord(route) ||
            typeof route.sourceTrackId !== 'string' ||
            typeof route.targetTrackId !== 'string' ||
            typeof route.targetDeviceId !== 'string' ||
            !targetDeviceIds.has(route.targetDeviceId)
        ) {
            throw new TypeError('Expected MF-06 routes to match capability-filtered target devices');
        }
        return { name: 'addSidechainRoute', arguments: { ...route } };
    });
}

/**
 * The MF-06/EX-06 sidechain capability's `protectedTargets` is the application's
 * own reason those devices and tracks stay out of `scope.targetIds`; reading it
 * back keeps the fixture's declared `plan.scope` in step with whatever
 * `getSidechainRoutingPromptScope` actually protected for this project state
 * (frozen tracks, already-satisfied device routes, unsupported devices, ...).
 */
function getMf06ProtectedTargetIds(userMessage: string): string[] {
    const capability = getProviderContext(userMessage).sidechainRoutingCapability;
    if (!isRecord(capability) || !Array.isArray(capability.protectedTargets)) {
        throw new TypeError('Expected MF-06 protected targets capability');
    }
    return capability.protectedTargets.map((target) => {
        if (!isRecord(target) || typeof target.id !== 'string') {
            throw new TypeError('Expected MF-06 protected target id');
        }
        return target.id;
    });
}

function useMf06WebLlmFixture(
    transform: (plan: ReturnType<typeof createMf06ProviderPlanFromUserMessage>) => void = () => undefined,
    intake: ScriptedTurn = literalMetricIntakeTurn
): void {
    runtimeMocks.generateWebLlmCompletion.mockImplementation(
        createTurnTrackedWebLlmResponder(
            (userMessage) => {
                const plan = createMf06ProviderPlanFromUserMessage(userMessage);
                transform(plan);
                return asCommandBatchProposal(plan, getMf06ProtectedTargetIds(userMessage));
            },
            { intake }
        )
    );
}

function useMf06HostedFixture({
    reverse = false,
    intake = literalMetricIntakeTurn,
}: { reverse?: boolean; intake?: ScriptedTurn } = {}): void {
    runtimeMocks.fetch.mockImplementation(
        createTurnTrackedHostedResponder((userMessage) => {
            const plan = createMf06ProviderPlanFromUserMessage(userMessage);
            if (reverse) {
                plan.reverse();
            }
            return asCommandBatchProposal(plan, getMf06ProtectedTargetIds(userMessage));
        }, intake)
    );
}

const maskingMetricIntake: ScriptedTurn = (userMessage, providerView) => {
    const capability = getProviderContext(userMessage).sidechainRoutingCapability;
    if (
        !isRecord(capability) ||
        !isRecord(capability.allowedAction) ||
        !Array.isArray(capability.allowedAction.exactRoutes)
    ) {
        throw new TypeError('Expected the published sidechain routes for the masking proposal.');
    }
    let workflowParameters: unknown;
    if (typeof providerView === 'string') {
        workflowParameters = readLocalPromptTool(providerView, 'selectWorkflowCapability')?.parameters;
    } else {
        workflowParameters = providerView?.find((tool) => tool.function.name === 'selectWorkflowCapability')?.function
            .parameters;
    }
    if (
        !isRecord(workflowParameters) ||
        !isRecord(workflowParameters.properties) ||
        !isRecord(workflowParameters.properties.catalogId)
    ) {
        throw new TypeError('Expected the actual workflow metric-intake schema.');
    }
    const catalogId = workflowParameters.properties.catalogId.const;
    if (typeof catalogId !== 'string') {
        throw new TypeError('Expected a published workflow metric catalog identity.');
    }

    const objective = readMetricPublication({ function: advertisedAnswerSchema(providerView) }).find(
        (candidate) => candidate.kind === 'unsupported'
    );
    if (objective === undefined) {
        throw new TypeError('Expected the published unsupported masking objective.');
    }
    return [
        {
            name: 'selectWorkflowCapability',
            arguments: {
                capabilityId: 'sidechain-routing',
                catalogId,
                metricIntent: {
                    kind: 'perceptual',
                    uncertainty: 'none',
                    objectives: [
                        {
                            objectiveId: objective.id,
                            scopeCandidateId: null,
                            referenceScopeCandidateId: null,
                            rangeCandidateId: null,
                        },
                    ],
                },
            },
        },
    ];
};

describe('drum bus prompt workflow', () => {
    // Set only by the two tests that spy on the real `applyRuntimeGraphDelta` to
    // prove routing reached the engine; `vi.clearAllMocks()` resets call history
    // but does not restore a spy's original implementation, so an un-restored
    // spy from one test would still be wrapping (and inflating call counts for)
    // the next test's use of the same real, module-scoped function.
    let engineDeltaSpy: RuntimeGraphDeltaSpy | undefined;

    beforeEach(async () => {
        vi.clearAllMocks();
        runtimeMocks.backend.value = 'webllm';
        runtimeMocks.renderOffline.mockResolvedValue(createTestAudioBuffer());
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() => asCommandBatchProposal(providerPlan, ['track-parallel']))
        );
        runtimeMocks.fetch.mockImplementation(
            createTurnTrackedHostedResponder(() => asCommandBatchProposal(providerPlan, ['track-parallel']))
        );
        vi.stubGlobal('fetch', runtimeMocks.fetch);
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
            },
        });
        await cloudSession.clear();
        await cloudSession.replace_runtime({
            provider: 'openai-compatible',
            authentication: 'none',
            session_id: null,
            model: 'fixture-model',
            base_url: 'http://localhost:1234/v1',
        });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('drum bus prompt workflow test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        commandBatchPreflightPort.setProvider(captureCommandBatchPreflightState);
        agentProjectInspectionPort.setProvider(failProjectInspection);
        commandProjectDivergencePort.setProvider(inspectAgentProjectDivergence);
        commandProjectRevisionPort.setProvider(captureProjectRevision);
        commandProjectRevisionPort.setLiveMatchIgnoringSaveWrites(projectRevisionMatchesLiveIgnoringSaveWrites);
        configureCommandBatchIdempotency({ canExecute: () => true });
        collaborationPorts.configureCollaborationAssetOwner({
            captureOwnerId: () => 'project:drum-bus-workflow',
        });
        audioEngineUseCases.configureRuntimeGraphProjectRevisionValidator(
            (expectedProjectRevision) => captureProjectRevision() === expectedProjectRevision
        );
        audioEngineUseCases.configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
        audioEngineUseCases.initEngineDeviceCollaborators();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getAudioRenderingHandlers());
        commandTrackDefaultsPort.setTrackColorProvider(() => 'oklch(0.40 0.08 250)');
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        clearAiHistory();
        clearPendingActionConfirmations();
        localStorage.removeItem('sourdaw:command-batch-idempotency:v1');
        clearAgentSectionRenderArtifacts();
        setArrangementEventBus({ emit: () => Promise.resolve() });
        setNotificationEventBus({ emit: () => Promise.resolve(), on: () => () => undefined });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        sidechainStore.set({ routes: [] });
        flushFixtureStorageOwner('sidechainRoutes');
        markerStore.set({ markers: [], sections: [] });
        flushFixtureStorageOwner('markers');
        const tracks = [
            createTrack('track-kick', 'Kick'),
            createTrack('track-snare', 'Snare'),
            createTrack('track-hats', 'Hats'),
            createTrack('track-parallel', 'Parallel Compression'),
            createTrack('track-room', 'Drum Room'),
        ];
        trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
        chatStore.set({
            messages: [],
            isGenerating: false,
            enableReasoning: true,
            chatMode: 'prompt',
        });
    });

    afterEach(async () => {
        clearUndoHistory();
        resetActionReplayAuthority();
        agentRunLifecycle.clear();
        clearHandlerRegistry();
        clearAiHistory();
        clearPendingActionConfirmations();
        audioEngineUseCases.configureRuntimeGraphProjectRevisionValidator(null);
        audioEngineUseCases.configureRuntimeGraphTopologyValidator(null);
        audioEngineUseCases.readAudioEngine().setUseCaseDeviceCollaborators(null);
        clearAgentSectionRenderArtifacts();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        markerStore.set({ markers: [], sections: [] });
        sidechainStore.set({ routes: [] });
        configureAutomergeStoragePort(null);
        await cloudSession.clear();
        removeCrdtDoc('root');
        vi.unstubAllGlobals();
        engineDeltaSpy?.mockRestore();
        engineDeltaSpy = undefined;
    });

    it('settles the EX-11 marker fixture write before proposal capture', () => {
        setEx11Project();
        const unownedMutationBaseline = captureUnownedProjectMutations();
        const documentBeforeFlush = getCrdtDoc<Record<string, unknown>>('root');

        expect(documentBeforeFlush).toMatchObject({ markers: { markers: [], sections: [] } });

        settleFixtureProjectWrites();

        expect(getCrdtDoc<Record<string, unknown>>('root')).toMatchObject({
            markers: {
                sections: [{ id: 'section-verse-one' }, { id: 'section-chorus-one' }],
            },
        });
        expect(captureUnownedProjectMutations()).toBe(unownedMutationBaseline + 1);
    });

    it('captures the production master target fingerprint while reaching confirmation', async () => {
        setEx11Project();
        useEx11WebLlmFixture();

        await sendChatMessage(EX11_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation).not.toBeNull();
        expect(confirmation?.approvalSnapshot.agentApproval?.targetFingerprints.master).toBe('system-output:master');
    });

    it('accepts a drum room named "Drums (Room)" as the EX-11 room routed to master', async () => {
        setEx11Project();
        const tracks = (trackStore.value?.tracks ?? []).map((track) =>
            track.id === 'track-room' ? { ...track, name: 'Drums (Room)' } : track
        );
        trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
        flushFixtureStorageOwner('tracks');
        ensureRealTrackStrips(tracks.map((track) => track.id));
        useEx11WebLlmFixture();

        await sendChatMessage(EX11_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation).not.toBeNull();
        expect(confirmation?.actions[0]).toMatchObject({
            type: 'createBus',
            payload: { expectedTrackOutputs: [{ trackId: 'track-room', outputId: 'master' }] },
        });
    });

    it('refuses the EX-11 scope for a routable track whose role no classifier could name', () => {
        setEx11Project();
        const tracks = [...(trackStore.value?.tracks ?? []), createTrack('track-audio-7', 'Audio 7')];
        trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
        flushFixtureStorageOwner('tracks');

        expect(getDrumRenderComparisonPromptScope(getProjectContext(), 'revision-test')).toEqual({
            status: 'invalid',
            reason: 'EX-11 track role is ambiguous: track-audio-7',
        });
    });

    it('protects Ref Mix and Guide tracks in EX-11 instead of refusing the scope as ambiguous', async () => {
        setEx11Project();
        const tracks = [
            ...(trackStore.value?.tracks ?? []),
            createTrack('track-ref-mix', 'Ref Mix'),
            createTrack('track-guide', 'Guide'),
        ];
        trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
        flushFixtureStorageOwner('tracks');
        ensureRealTrackStrips(tracks.map((track) => track.id));
        useEx11WebLlmFixture();

        await sendChatMessage(EX11_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation).not.toBeNull();
        expect(confirmation?.protectedUnchanged).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ id: 'track-ref-mix' }),
                expect.objectContaining({ id: 'track-guide' }),
            ])
        );
        expect(confirmation?.affectedIds).not.toContain('track-ref-mix');
        expect(confirmation?.affectedIds).not.toContain('track-guide');
    });

    it('inspects only the supplied project document and preserves a real master-track fingerprint', () => {
        setEx11Project();
        const rawDocument = getCrdtDoc<Record<string, unknown>>('root');
        if (!rawDocument) {
            throw new TypeError('Expected root project document');
        }
        const rawTracks = rawDocument.tracks;
        if (!isRecord(rawTracks) || !Array.isArray(rawTracks.tracks)) {
            throw new TypeError('Expected raw project tracks');
        }
        const historicalMaster = {
            ...createTrack('master', 'Historical Master', 'master'),
            gain: 0.73,
            outputId: 'hw_out',
        };
        const suppliedDocument: Record<string, unknown> = {
            ...structuredClone(rawDocument),
            tracks: {
                ...structuredClone(rawTracks),
                tracks: [...structuredClone(rawTracks.tracks), historicalMaster],
            },
        };
        const ambientFailure = () => {
            throw new Error('document inspection touched ambient preflight state');
        };
        const ambientSpies = [
            vi.spyOn(getProjectContextModule, 'getProjectContext').mockImplementation(ambientFailure),
            vi.spyOn(audioBufferCache, 'has').mockImplementation(ambientFailure),
            vi.spyOn(collaborationUseCases, 'getAssetTransfer').mockImplementation(ambientFailure),
            vi.spyOn(crdtDocumentUseCases, 'captureProjectRevision').mockImplementation(ambientFailure),
        ];
        let historicalInspection: ReturnType<typeof captureAgentProjectInspectionState>;
        let repeatedInspection: ReturnType<typeof captureAgentProjectInspectionState>;
        try {
            historicalInspection = captureAgentProjectInspectionState({
                projectDocument: suppliedDocument,
                targetIds: ['master'],
            });

            const liveMaster = { ...createTrack('master', 'Ambient Live Master', 'master'), gain: 0.19 };
            trackStore.set({ tracks: [liveMaster], selectedTrackId: null, ghostClips: [] });
            repeatedInspection = captureAgentProjectInspectionState({
                projectDocument: suppliedDocument,
                targetIds: ['master'],
            });
        } finally {
            for (const spy of ambientSpies) {
                spy.mockRestore();
            }
        }

        expect(repeatedInspection).toEqual(historicalInspection);
        expect(historicalInspection.audioGraphValid).toBe(true);
        expect(historicalInspection.projectInvariantsValid).toBe(true);
        expect(historicalInspection.targetFingerprints.master).toContain('Historical Master');
        expect(historicalInspection.targetFingerprints.master).not.toBe('system-output:master');
    });

    it('grounds EX-11 into the dependency-ordered drum, parallel, gain, and render batch', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        const roomBefore = structuredClone(getTrack('track-room'));
        const bassBefore = structuredClone(getTrack('track-bass'));

        await sendChatMessage(EX11_PROMPT);

        expect(runtimeMocks.generateWebLlmCompletion).toHaveBeenCalledTimes(3);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation?.actions.map((action) => action.type)).toEqual([
            'createBus',
            'setTrackOutput',
            'setTrackOutput',
            'setTrackOutput',
            'createBus',
            'addDevice',
            'setDeviceParameter',
            'addSend',
            'setTrackGain',
            'renderProjectSections',
        ]);
        const drumBusAction = confirmation?.actions[0];
        const parallelBusAction = confirmation?.actions[4];
        const compressorAction = confirmation?.actions[5];
        if (
            drumBusAction?.type !== 'createBus' ||
            !drumBusAction.payload.busId ||
            parallelBusAction?.type !== 'createBus' ||
            !parallelBusAction.payload.busId ||
            compressorAction?.type !== 'addDevice' ||
            !compressorAction.payload.deviceId
        ) {
            throw new Error('Expected application-owned EX-11 bus and device identities');
        }
        const drumBusId = drumBusAction.payload.busId;
        const parallelBusId = parallelBusAction.payload.busId;
        const compressorDeviceId = compressorAction.payload.deviceId;
        const targetGain = 10 ** (-1.5 / 20);
        const sendLevel = 10 ** (-12 / 20);
        expect(confirmation?.actions).toEqual([
            {
                type: 'createBus',
                payload: {
                    name: 'Drum Bus',
                    busId: drumBusId,
                    initialGain: 1,
                    expectedAbsentTrackNames: ['Drum Bus', 'Parallel Compression'],
                    expectedTrackOutputs: [{ trackId: 'track-room', outputId: 'master' }],
                },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-kick', outputId: drumBusId, expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-snare', outputId: drumBusId, expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-hats', outputId: drumBusId, expectedOutputId: 'master' },
            },
            {
                type: 'createBus',
                payload: { name: 'Parallel Compression', busId: parallelBusId, initialGain: 1 },
            },
            {
                type: 'addDevice',
                payload: {
                    trackId: parallelBusId,
                    deviceType: 'builtin-compressor',
                    deviceId: compressorDeviceId,
                    expectedDeviceIds: [],
                    expectedFrozen: false,
                },
            },
            // The placed compressor starts with Auto Makeup off; the workflow's parallel gain
            // was voiced with it on (ADR 0064).
            {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: compressorDeviceId,
                    paramId: 'comp-auto-makeup',
                    value: 1,
                    expectedTrackId: parallelBusId,
                    expectedDeviceType: 'builtin-compressor',
                    expectedDeviceIds: [compressorDeviceId],
                    expectedValue: 0,
                    expectedTrackFrozen: false,
                    automationRecordingPolicy: 'suppressed',
                },
            },
            {
                type: 'addSend',
                payload: {
                    trackId: drumBusId,
                    busId: parallelBusId,
                    level: sendLevel,
                    preFader: false,
                    expectedAbsent: true,
                },
            },
            {
                type: 'setTrackGain',
                payload: {
                    trackId: parallelBusId,
                    gain: targetGain,
                    expectedGain: 1,
                    automationRecordingPolicy: 'suppressed',
                },
            },
            {
                type: 'renderProjectSections',
                payload: {
                    sectionIds: ['section-verse-one', 'section-chorus-one'],
                    jobs: [
                        expect.objectContaining({
                            sectionId: 'section-verse-one',
                            sectionName: 'Verse One',
                            startBeat: 0,
                            endBeat: 16,
                            sampleRate: 44_100,
                            tailSeconds: 0,
                        }),
                        expect.objectContaining({
                            sectionId: 'section-chorus-one',
                            sectionName: 'Chorus One',
                            startBeat: 16,
                            endBeat: 48,
                            sampleRate: 44_100,
                            tailSeconds: 0,
                        }),
                    ],
                },
            },
        ]);
        expect(confirmation?.protectedUnchanged).toContainEqual({
            id: 'track-room',
            name: 'Drum Room direct-to-Master route',
        });
        const proposal = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(proposal?.content).toContain(`Create bus "Drum Bus" (${drumBusId}) at unity gain`);
        expect(proposal?.content).toContain(`Create post-fader send from "Drum Bus" (${drumBusId})`);
        expect(proposal?.content).toContain(`Set "Parallel Compression" (${parallelBusId}) fader from 0 dB to -1.5 dB`);
        expect(proposal?.content).toContain('Render "Verse One" (section-verse-one)');

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });

        expect(['track-kick', 'track-snare', 'track-hats'].map((id) => getTrack(id).outputId)).toEqual([
            drumBusId,
            drumBusId,
            drumBusId,
        ]);
        expect(getTrack(drumBusId).sends).toEqual([{ busId: parallelBusId, level: sendLevel, preFader: false }]);
        expect(getTrack(parallelBusId)).toMatchObject({
            gain: targetGain,
            devices: [{ id: compressorDeviceId, type: 'builtin-compressor' }],
        });
        expect(getTrack('track-room')).toEqual(roomBefore);
        expect(getTrack('track-bass')).toEqual(bassBefore);
        expect(getAgentSectionRenderArtifacts().map((artifact) => artifact.sectionId)).toEqual([
            'section-verse-one',
            'section-chorus-one',
        ]);
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(2);

        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain(`Create post-fader send from "Drum Bus" (${drumBusId})`);
        expect(receipt?.content).toContain('Render "Verse One" (section-verse-one)');
        expect(receipt?.content).toContain('Protected unchanged: "Drum Room direct-to-Master route" (track-room)');
        expect(receipt?.content).toContain('Outcome: committed');

        await undo();
        expect(trackStore.value?.tracks.some((track) => track.id === drumBusId || track.id === parallelBusId)).toBe(
            false
        );
        expect(['track-kick', 'track-snare', 'track-hats'].map((id) => getTrack(id).outputId)).toEqual([
            'master',
            'master',
            'master',
        ]);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
        expect(getTrack('track-room')).toEqual(roomBefore);

        await redo();
        expect(['track-kick', 'track-snare', 'track-hats'].map((id) => getTrack(id).outputId)).toEqual([
            drumBusId,
            drumBusId,
            drumBusId,
        ]);
        expect(getTrack(parallelBusId).gain).toBe(targetGain);
        expect(getAgentSectionRenderArtifacts().map((artifact) => artifact.sectionId)).toEqual([
            'section-verse-one',
            'section-chorus-one',
        ]);
        expect(getTrack('track-room')).toEqual(roomBefore);
    });

    it('normalizes the hosted provider to the same semantic EX-11 batch', async () => {
        setEx11Project();
        useEx11HostedFixture();

        await sendChatMessage(
            'Build the close-drum and parallel buses, keep the room direct, trim the parallel return 1.5 dB, then render the first verse and chorus as a comparison.'
        );

        expect(runtimeMocks.fetch).toHaveBeenCalledTimes(3);
        const hostedMessage = getHostedUserMessage(getHostedRequestBody());
        expect(hostedMessage).toContain('drumRenderComparisonCapability');
        expect(hostedMessage).toContain('track-room');
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation?.actions.map((action) => action.type)).toEqual([
            'createBus',
            'setTrackOutput',
            'setTrackOutput',
            'setTrackOutput',
            'createBus',
            'addDevice',
            'setDeviceParameter',
            'addSend',
            'setTrackGain',
            'renderProjectSections',
        ]);

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });
        expect(getAgentSectionRenderArtifacts().map((artifact) => artifact.sectionId)).toEqual([
            'section-verse-one',
            'section-chorus-one',
        ]);
        expect(getTrack('track-room').outputId).toBe('master');
    });

    it('keeps grouped redo retryable when the protected room route changes after undo', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        await confirmPendingChatActions({ confirmationId: confirmation.id });
        await undo();
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === 'track-room' ? { ...track, outputId: 'track-bass' } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        const collaboratorState = structuredClone(trackStore.value?.tracks ?? []);
        const futureBefore = structuredClone(undoStore.value?.future ?? []);

        await redo();

        expect(trackStore.value?.tracks).toEqual(collaboratorState);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(2);
        expect(undoStore.value?.future).toEqual(futureBefore);
    });

    it('keeps grouped redo retryable when a collaborator claims a reserved bus name after undo', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        await confirmPendingChatActions({ confirmationId: confirmation.id });
        await undo();
        const collaboratorBus = createTrack('track-collaborator-drum-bus', 'Drum Bus');
        trackStore.set({
            tracks: [...(trackStore.value?.tracks ?? []), collaboratorBus],
            selectedTrackId: null,
            ghostClips: [],
        });
        const collaboratorState = structuredClone(trackStore.value?.tracks ?? []);
        const futureBefore = structuredClone(undoStore.value?.future ?? []);

        await redo();

        expect(trackStore.value?.tracks).toEqual(collaboratorState);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(2);
        expect(undoStore.value?.future).toEqual(futureBefore);
    });

    it('rejects provider omission and target enlargement before confirmation', async () => {
        setEx11Project();
        useEx11HostedFixture((plan) => plan.filter((call) => call.name !== 'setTrackGain'));

        await sendChatMessage(EX11_PROMPT);

        expect(chatStore.value?.messages.some((message) => message.pendingActionConfirmationId)).toBe(false);
        expect(trackStore.value?.tracks.some((track) => track.name === 'Drum Bus')).toBe(false);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);

        clearAiHistory();
        clearPendingActionConfirmations();
        chatStore.set({ messages: [], isGenerating: false, enableReasoning: true, chatMode: 'prompt' });
        useEx11HostedFixture((plan) => [
            ...plan,
            { name: 'setTrackOutput', arguments: { trackId: 'track-bass', outputId: '$drum-bus' } },
        ]);

        await sendChatMessage(EX11_PROMPT);

        expect(chatStore.value?.messages.some((message) => message.pendingActionConfirmationId)).toBe(false);
        expect(getTrack('track-bass').outputId).toBe('master');
    });

    it('rejects unavailable room and section scope before the provider can propose a write', async () => {
        setEx11Project();
        const room = getTrack('track-room');
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === room.id ? { ...track, outputId: 'track-bass' } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        useEx11WebLlmFixture();

        await sendChatMessage(EX11_PROMPT);

        expect(chatStore.value?.messages.some((message) => message.pendingActionConfirmationId)).toBe(false);
        expect(getTrack('track-room').outputId).toBe('track-bass');
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
    });

    /**
     * `beforeEach` wires `failProjectInspection` on `agentProjectInspectionPort`,
     * so `inspectAgentProjectDivergence` answers `ambiguous-same-object` for any
     * settled post-proposal revision change (including an edit to an unrelated
     * track such as `Bass DI`).
     */
    it('aborts the whole EX-11 batch with ambiguous-same-object divergence when project inspection fails after a post-proposal change', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === 'track-snare' ? { ...track, outputId: 'track-bass' } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        flushFixtureStorageOwner('tracks');
        const collaboratorState = structuredClone(trackStore.value?.tracks ?? []);

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result).toMatchObject({ status: 'invalidated' });
        if (result.status !== 'invalidated') {
            throw new Error(`Expected invalidated confirmation, received ${result.status}`);
        }
        expect(result.reason).toBe(AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON);
        expect(trackStore.value?.tracks).toEqual(collaboratorState);
        expect(trackStore.value?.tracks.some((track) => track.name === 'Drum Bus')).toBe(false);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
        expect(runtimeMocks.renderOffline).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
    });

    it('revalidates and requests reapproval for EX-11 when an unrelated track is renamed with project inspection configured', async () => {
        setEx11Project();
        agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === 'track-bass' ? { ...track, name: 'Bass DI Renamed' } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        flushFixtureStorageOwner('tracks');
        const collaboratorState = structuredClone(trackStore.value?.tracks ?? []);

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result).toEqual({
            status: 'reapproval_required',
            divergence: {
                kind: 'non-overlapping',
                mayReapply: true,
                repairCandidates: [],
                targetIds: [],
            },
        });
        expect(trackStore.value?.tracks).toEqual(collaboratorState);
        expect(trackStore.value?.tracks.some((track) => track.name === 'Drum Bus')).toBe(false);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
        expect(runtimeMocks.renderOffline).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
    });

    it('invalidates EX-11 naming only the changed routed target when project inspection is configured', async () => {
        setEx11Project();
        agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === 'track-snare' ? { ...track, outputId: 'track-bass' } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        flushFixtureStorageOwner('tracks');
        const collaboratorState = structuredClone(trackStore.value?.tracks ?? []);

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result).toEqual({
            status: 'invalidated',
            reason: AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON,
            divergence: {
                kind: 'ambiguous-same-object',
                mayReapply: false,
                repairCandidates: [{ kind: 'review-ambiguous-target', targetIds: ['track-snare'] }],
                targetIds: ['track-snare'],
            },
        });
        expect(trackStore.value?.tracks).toEqual(collaboratorState);
        expect(trackStore.value?.tracks.some((track) => track.name === 'Drum Bus')).toBe(false);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
        expect(runtimeMocks.renderOffline).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
    });

    it('retries only missing renders after a durable partial commit and keeps the project batch unchanged', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        const renderAction = confirmation.actions.find((action) => action.type === 'renderProjectSections');
        if (renderAction?.type !== 'renderProjectSections' || !renderAction.payload.jobs) {
            throw new Error('Expected materialized EX-11 render jobs');
        }
        const approvedRenderJobs = renderAction.payload.jobs;
        const failedJob = approvedRenderJobs[1];
        if (!failedJob || failedJob.sectionName !== 'Chorus One') {
            throw new Error('Expected the materialized Chorus One render job');
        }
        runtimeMocks.renderOffline.mockImplementation((options: { startBeat?: number }) => {
            if (options.startBeat === 16) {
                return Promise.reject(new Error('comparison renderer unavailable'));
            }
            return Promise.resolve(createTestAudioBuffer());
        });

        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            durableCommit: true,
            reason: expect.stringContaining('comparison renderer unavailable'),
            effects: [
                {
                    kind: 'external-effect',
                    operation: 'renderProjectSections',
                    state: 'pending',
                    remediation: 'reconcile',
                    reason: expect.stringContaining('comparison renderer unavailable'),
                },
            ],
            continuation: {
                authority: 'authoritative-collaboration-host',
                idempotency: 'project-checkpoint',
                kind: 'manual-repair',
            },
        });

        expect(getAgentSectionRenderArtifacts()).toEqual([expect.objectContaining({ sectionId: 'section-verse-one' })]);
        // A confirmation spends one render attempt per approved job. The failed
        // job is left to the explicit retry below, which reserves its own render
        // budget and re-checks artifact-attachment authority; a silent second
        // pass inside the confirmation would do neither.
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(approvedRenderJobs.length);
        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation.id
        );
        expect(receipt?.content).toContain('The project change is durably committed:');
        expect(receipt?.content).toContain('Outcome: committed-with-warning');
        expect(receipt?.content).toContain('At least one external effect remains pending');
        expect(receipt?.content).toContain('comparison renderer unavailable');
        expect(receipt?.content).toContain('the project mutation will not replay');
        expect(undoStore.value?.past).toHaveLength(10);

        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'failed',
            followUpStatus: 'retryable',
            followUpProjectRevision: expect.any(String),
            executedActions: expect.arrayContaining([
                expect.objectContaining({
                    actionType: 'renderProjectSections',
                    commandId: expect.any(String),
                    commandSchemaVersion: expect.any(Number),
                    executionKind: 'project',
                    outcome: 'committed-with-warning',
                }),
            ]),
        });
        expect(
            selectAgentRunPendingEffectRecoveries(readAgentRunState()).find(
                ({ runId, batchId }) => runId === confirmation.runId && batchId === confirmation.groupId
            )
        ).toBeUndefined();
        const committedConfirmation = getPendingActionConfirmation(confirmation.id);
        if (!committedConfirmation?.followUpProjectRevision) {
            throw new Error('Expected committed render confirmation');
        }
        const approvedBatch = committedConfirmation.approvalSnapshot.commandBatch;
        const firstExecution = committedConfirmation.executedActions[0];
        const secondExecution = committedConfirmation.executedActions[1];
        const warnedRenderExecution = committedConfirmation.executedActions.find(
            (execution) =>
                execution.actionType === 'renderProjectSections' && execution.outcome === 'committed-with-warning'
        );
        const omittedCommittedExecutionIndex = committedConfirmation.executedActions.findIndex(
            (execution) =>
                execution.actionType !== 'renderProjectSections' &&
                (execution.outcome === 'committed' || execution.outcome === 'committed-with-warning')
        );
        if (
            !approvedBatch ||
            !firstExecution ||
            !secondExecution ||
            firstExecution.commandSchemaVersion === undefined ||
            !warnedRenderExecution?.commandId ||
            omittedCommittedExecutionIndex === -1
        ) {
            throw new Error('Expected approved command and execution receipt evidence');
        }
        const durableReceipt = await getVersionedCommandBatchIdempotentReplay({
            authority: approvedBatch.authority,
            serialized: approvedBatch.serialized,
        });
        const parsedApprovedBatch: unknown = JSON.parse(approvedBatch.serialized);
        if (!isRecord(parsedApprovedBatch)) {
            throw new Error('Expected parsed approved batch evidence');
        }
        expect(durableReceipt).toMatchObject({
            atomicity: 'durable-atomic-with-non-atomic-effects',
            outcome: 'partially-committed',
        });
        expect({
            envelopeRunId: parsedApprovedBatch.runId,
            receiptRunId: durableReceipt?.runId,
            confirmationRunId: committedConfirmation.runId,
            envelopeBatchId: parsedApprovedBatch.batchId,
            receiptBatchId: durableReceipt?.batchId,
            confirmationGroupId: committedConfirmation.groupId,
            envelopeBaseRevision: parsedApprovedBatch.baseRevision,
            confirmationProjectRevision: committedConfirmation.projectRevision,
        }).toEqual({
            envelopeRunId: committedConfirmation.runId,
            receiptRunId: committedConfirmation.runId,
            confirmationRunId: committedConfirmation.runId,
            envelopeBatchId: committedConfirmation.groupId,
            receiptBatchId: committedConfirmation.groupId,
            confirmationGroupId: committedConfirmation.groupId,
            envelopeBaseRevision: committedConfirmation.projectRevision,
            confirmationProjectRevision: committedConfirmation.projectRevision,
        });
        expect(durableReceipt?.resulting).toBeNull();
        expect(
            durableReceipt?.commandOutcomes.filter(
                ({ commandId, operation }) =>
                    commandId === warnedRenderExecution.commandId && operation === 'renderProjectSections'
            )
        ).toEqual([
            expect.objectContaining({
                commandId: warnedRenderExecution.commandId,
                operation: 'renderProjectSections',
                outcome: 'committed',
            }),
        ]);
        expect(durableReceipt?.pendingEffects).toEqual([
            expect.objectContaining({
                commandId: warnedRenderExecution.commandId,
                kind: 'external-effect',
                operation: 'renderProjectSections',
                remediation: 'reconcile',
                state: 'pending',
            }),
        ]);
        const renderPendingEffect = durableReceipt?.pendingEffects[0];
        const unrelatedCommandOutcome = durableReceipt?.commandOutcomes.find(
            ({ commandId }) => commandId !== warnedRenderExecution.commandId
        );
        if (
            !durableReceipt ||
            !renderPendingEffect ||
            renderPendingEffect.kind !== 'external-effect' ||
            renderPendingEffect.remediation !== 'reconcile' ||
            !unrelatedCommandOutcome
        ) {
            throw new Error('Expected independently mutable durable render recovery evidence');
        }
        const receiptIdentity = `${String(durableReceipt.schemaVersion)}:${durableReceipt.runId}:${durableReceipt.batchId}:${durableReceipt.outcome}`;
        const trackedRun = agentRunLifecycle.get(committedConfirmation.runId);
        const matchingRunReceipts = trackedRun?.receipts.filter(({ workId }) => workId === durableReceipt.batchId);
        const matchingContinuations = trackedRun?.pendingEffectContinuations.filter(
            ({ batchId }) => batchId === durableReceipt.batchId
        );
        expect(trackedRun?.revisions.committed).toBe(committedConfirmation.followUpProjectRevision);
        expect(matchingRunReceipts).toEqual([
            expect.objectContaining({ workId: durableReceipt.batchId, receiptIdentity }),
        ]);
        expect(matchingContinuations).toEqual([
            expect.objectContaining({
                authority: approvedBatch.authority,
                batchId: durableReceipt.batchId,
                receiptIdentity,
                recovery: 'reconcile-batch',
                serializedBatch: approvedBatch.serialized,
            }),
        ]);
        const pendingEffectContinuation = matchingContinuations?.[0];
        if (!trackedRun?.revisions.committed || !pendingEffectContinuation) {
            throw new Error('Expected durable agent-run retry evidence');
        }
        const setStoredConfirmation = (candidate: PendingAppActionConfirmation): void => {
            replacePendingActionConfirmationForTest(candidate);
        };
        const retryProofMismatchReason =
            'The retained render retry proof no longer matches the committed project batch.';
        const expectRetryProofRejected = async (
            label: string,
            candidate: PendingAppActionConfirmation
        ): Promise<void> => {
            setStoredConfirmation(candidate);
            const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;
            const result = await confirmPendingChatActions({ confirmationId: confirmation.id });
            expect(result, label).toEqual({ status: 'failed', reason: retryProofMismatchReason });
            expect(runtimeMocks.renderOffline, `${label}: render call count`).toHaveBeenCalledTimes(renderCallCount);
        };
        const expectRetryNotPending = async (label: string, candidate: PendingAppActionConfirmation): Promise<void> => {
            setStoredConfirmation(candidate);
            const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;
            const result = await confirmPendingChatActions({ confirmationId: confirmation.id });
            expect(result, label).toEqual({ status: 'not_pending', currentStatus: candidate.status });
            expect(runtimeMocks.renderOffline, `${label}: render call count`).toHaveBeenCalledTimes(renderCallCount);
        };
        const withDurableReceiptFixture = async (
            label: string,
            suffix: string,
            receiptFixture: typeof durableReceipt
        ): Promise<void> => {
            const originalRecords = localStorage.getItem('sourdaw:command-batch-idempotency:v1');
            const records: unknown = JSON.parse(originalRecords ?? '[]');
            if (!Array.isArray(records)) {
                throw new TypeError('Expected configured idempotency fixture records');
            }
            const serializedBatch: unknown = JSON.parse(approvedBatch.serialized);
            if (
                !isRecord(serializedBatch) ||
                typeof serializedBatch.idempotencyKey !== 'string' ||
                typeof serializedBatch.projectId !== 'string'
            ) {
                throw new Error('Expected valid approved batch identity');
            }
            const idempotencyKey = `${serializedBatch.idempotencyKey}:${suffix}`;
            const candidate: PendingAppActionConfirmation = {
                ...committedConfirmation,
                approvalSnapshot: {
                    ...committedConfirmation.approvalSnapshot,
                    commandBatch: {
                        ...approvedBatch,
                        serialized: JSON.stringify({ ...serializedBatch, idempotencyKey }),
                    },
                },
            };
            localStorage.setItem(
                'sourdaw:command-batch-idempotency:v1',
                JSON.stringify([
                    ...records,
                    {
                        schemaVersion: 1,
                        projectId: serializedBatch.projectId,
                        idempotencyKey,
                        contentHash: durableReceipt.contentHash,
                        state: 'complete',
                        serializedReceipt: JSON.stringify(receiptFixture),
                        updatedAt: Date.now(),
                    },
                ])
            );
            agentRunLifecycle.recordPendingEffectContinuation({
                runId: committedConfirmation.runId,
                continuation: {
                    ...pendingEffectContinuation,
                    serializedBatch: candidate.approvalSnapshot.commandBatch?.serialized ?? '',
                },
            });
            try {
                await expectRetryProofRejected(label, candidate);
            } finally {
                agentRunLifecycle.recordPendingEffectContinuation({
                    runId: committedConfirmation.runId,
                    continuation: pendingEffectContinuation,
                });
                if (originalRecords === null) {
                    localStorage.removeItem('sourdaw:command-batch-idempotency:v1');
                } else {
                    localStorage.setItem('sourdaw:command-batch-idempotency:v1', originalRecords);
                }
            }
        };
        const withFirstExecution = (
            update: Partial<PendingAppActionConfirmation['executedActions'][number]>
        ): PendingAppActionConfirmation => ({
            ...committedConfirmation,
            executedActions: committedConfirmation.executedActions.map((execution, index) =>
                index === 0 ? { ...execution, ...update } : execution
            ),
        });
        const withWarnedRenderExecution = (
            update: Partial<PendingAppActionConfirmation['executedActions'][number]>
        ): PendingAppActionConfirmation => ({
            ...committedConfirmation,
            executedActions: committedConfirmation.executedActions.map((execution) =>
                execution.commandId === warnedRenderExecution.commandId ? { ...execution, ...update } : execution
            ),
        });
        const withDuplicateExecutionId = (): PendingAppActionConfirmation => ({
            ...committedConfirmation,
            executedActions: committedConfirmation.executedActions.map((execution, index) =>
                index === 1 ? structuredClone(firstExecution) : execution
            ),
        });
        const withMissingCommittedExecution = (): PendingAppActionConfirmation => ({
            ...committedConfirmation,
            executedActions: committedConfirmation.executedActions.filter(
                (_execution, index) => index !== omittedCommittedExecutionIndex
            ),
        });
        const withMismatchedExecutionOperation = (): PendingAppActionConfirmation => ({
            ...committedConfirmation,
            executedActions: committedConfirmation.executedActions.map((execution, index) =>
                index === omittedCommittedExecutionIndex ? { ...execution, actionType: 'setTempo' } : execution
            ),
        });
        const withUncheckpointedBatchIdentity = (): PendingAppActionConfirmation => {
            const serializedBatch: unknown = JSON.parse(approvedBatch.serialized);
            if (!isRecord(serializedBatch) || typeof serializedBatch.idempotencyKey !== 'string') {
                throw new Error('Expected valid approved batch identity');
            }
            return {
                ...committedConfirmation,
                approvalSnapshot: {
                    ...committedConfirmation.approvalSnapshot,
                    commandBatch: {
                        ...approvedBatch,
                        serialized: JSON.stringify({
                            ...serializedBatch,
                            idempotencyKey: `${serializedBatch.idempotencyKey}:without-durable-receipt`,
                        }),
                    },
                },
            };
        };
        const withAlteredRenderJobPayload = (): PendingAppActionConfirmation => ({
            ...committedConfirmation,
            approvalSnapshot: {
                ...committedConfirmation.approvalSnapshot,
                actions: committedConfirmation.approvalSnapshot.actions.map((action) =>
                    action.type === 'renderProjectSections' && action.payload.jobs
                        ? {
                              ...action,
                              payload: {
                                  ...action.payload,
                                  jobs: action.payload.jobs.map((job) =>
                                      job.jobId === failedJob.jobId ? { ...job, startBeat: job.startBeat + 1 } : job
                                  ),
                              },
                          }
                        : action
                ),
            },
        });

        const durablePendingEffectCases: ReadonlyArray<{
            label: string;
            pendingEffects: typeof durableReceipt.pendingEffects;
            suffix: string;
        }> = [
            {
                label: 'durable pending effect bound to another command must fail closed',
                suffix: 'wrong-pending-effect-command',
                pendingEffects: [
                    {
                        ...renderPendingEffect,
                        commandId: unrelatedCommandOutcome.commandId,
                        operation: unrelatedCommandOutcome.operation,
                    },
                ],
            },
            {
                label: 'durable render pending effect with manual repair must fail closed',
                suffix: 'wrong-pending-effect-remediation',
                pendingEffects: [{ ...renderPendingEffect, remediation: 'manual-repair' }],
            },
            {
                label: 'ambiguous durable pending effect cardinality must fail closed',
                suffix: 'ambiguous-pending-effects',
                pendingEffects: [
                    renderPendingEffect,
                    {
                        ...renderPendingEffect,
                        commandId: unrelatedCommandOutcome.commandId,
                        operation: unrelatedCommandOutcome.operation,
                    },
                ],
            },
        ];

        for (const { label, pendingEffects, suffix } of durablePendingEffectCases) {
            await withDurableReceiptFixture(label, suffix, { ...durableReceipt, pendingEffects });
        }

        await withDurableReceiptFixture('durable render command no-op must fail closed', 'render-command-no-op', {
            ...durableReceipt,
            commandOutcomes: durableReceipt.commandOutcomes.map((commandOutcome) =>
                commandOutcome.commandId === warnedRenderExecution.commandId
                    ? { ...commandOutcome, outcome: 'no-op' }
                    : commandOutcome
            ),
        });

        const durableBatchBindingCases: ReadonlyArray<{
            candidate: PendingAppActionConfirmation;
            label: string;
        }> = [
            {
                label: 'confirmation run graft must fail closed',
                candidate: { ...committedConfirmation, runId: `${committedConfirmation.runId}:graft` },
            },
            {
                label: 'confirmation batch graft must fail closed',
                candidate: { ...committedConfirmation, groupId: `${committedConfirmation.groupId}:graft` },
            },
            {
                label: 'confirmation base revision graft must fail closed',
                candidate: {
                    ...committedConfirmation,
                    projectRevision: `${committedConfirmation.projectRevision}:graft`,
                },
            },
        ];
        for (const { candidate, label } of durableBatchBindingCases) {
            await expectRetryProofRejected(label, candidate);
        }

        agentRunLifecycle.recordCommittedWork({
            runId: committedConfirmation.runId,
            workId: durableReceipt.batchId,
            receiptIdentity: `${receiptIdentity}:graft`,
            committedRevision: trackedRun.revisions.committed,
            completesRun: false,
        });
        await expectRetryProofRejected('agent-run receipt identity graft must fail closed', committedConfirmation);
        agentRunLifecycle.recordCommittedWork({
            runId: committedConfirmation.runId,
            workId: durableReceipt.batchId,
            receiptIdentity,
            committedRevision: trackedRun.revisions.committed,
            completesRun: false,
        });

        const continuationGraftCases = [
            {
                label: 'agent-run continuation receipt identity graft must fail closed',
                continuation: { ...pendingEffectContinuation, receiptIdentity: `${receiptIdentity}:graft` },
            },
            {
                label: 'agent-run continuation serialized batch graft must fail closed',
                continuation: {
                    ...pendingEffectContinuation,
                    serializedBatch: `${pendingEffectContinuation.serializedBatch} `,
                },
            },
            {
                label: 'agent-run continuation authority graft must fail closed',
                continuation: {
                    ...pendingEffectContinuation,
                    authority: {
                        ...pendingEffectContinuation.authority,
                        projectId: `${pendingEffectContinuation.authority.projectId}:graft`,
                    },
                },
            },
        ];
        for (const { continuation, label } of continuationGraftCases) {
            try {
                agentRunLifecycle.recordPendingEffectContinuation({
                    runId: committedConfirmation.runId,
                    continuation,
                });
            } catch (error) {
                throw new Error(label, { cause: error });
            }
            await expectRetryProofRejected(label, committedConfirmation);
            agentRunLifecycle.recordPendingEffectContinuation({
                runId: committedConfirmation.runId,
                continuation: pendingEffectContinuation,
            });
        }

        await expectRetryNotPending('non-retryable follow-up must fail closed', {
            ...committedConfirmation,
            followUpStatus: 'failed',
        });
        await expectRetryNotPending('invalidated confirmation must fail closed', {
            ...committedConfirmation,
            status: 'invalidated',
        });
        await expectRetryProofRejected(
            'missing one non-render committed execution receipt must fail closed',
            withMissingCommittedExecution()
        );
        await expectRetryNotPending('missing follow-up project revision must fail closed', {
            ...committedConfirmation,
            followUpProjectRevision: null,
        });
        await expectRetryProofRejected('malformed approved command batch must fail closed', {
            ...committedConfirmation,
            approvalSnapshot: {
                ...committedConfirmation.approvalSnapshot,
                commandBatch: { ...approvedBatch, serialized: '{' },
            },
        });
        await expectRetryProofRejected(
            'altered approved render job payload must fail closed',
            withAlteredRenderJobPayload()
        );
        const absentDurableReceiptConfirmation = withUncheckpointedBatchIdentity();
        await expectRetryProofRejected(
            'valid-looking retry without a durable batch receipt must fail closed',
            absentDurableReceiptConfirmation
        );
        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'failed',
            followUpStatus: 'failed',
            error: retryProofMismatchReason,
        });
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation.id)
        ).toMatchObject({
            pendingActionConfirmationStatus: 'failed',
            pendingActionFollowUpStatus: 'failed',
            error: retryProofMismatchReason,
            content: expect.stringMatching(
                /missing section renders were not retried.*retained proof no longer matches.*project actions were not replayed.*verify the project state/iu
            ),
        });
        await expectRetryProofRejected(
            'same-count duplicate execution IDs must fail closed',
            withDuplicateExecutionId()
        );
        await expectRetryProofRejected(
            'same-count wrong execution schema version must fail closed',
            withFirstExecution({ commandSchemaVersion: firstExecution.commandSchemaVersion + 1 })
        );
        await expectRetryProofRejected(
            'same-count unknown command receipt must fail closed',
            withFirstExecution({ commandId: 'unauthorized-command-id' })
        );
        await expectRetryProofRejected(
            'same-count non-project receipt must fail closed',
            withFirstExecution({ executionKind: 'runtime' })
        );
        await expectRetryProofRejected(
            'same-count execution operation mismatch must fail closed',
            withMismatchedExecutionOperation()
        );
        await expectRetryProofRejected(
            'same-count non-committed receipt must fail closed',
            withFirstExecution({ outcome: 'executed-with-warning' })
        );
        await expectRetryProofRejected(
            'render execution without the committed warning must fail closed',
            withWarnedRenderExecution({ outcome: 'committed' })
        );
        setStoredConfirmation(committedConfirmation);
        const committedTracks = structuredClone(trackStore.value?.tracks ?? []);

        const failedRetryCallIndex = runtimeMocks.renderOffline.mock.calls.length;
        const failedRetry = await confirmPendingChatActions({ confirmationId: confirmation.id });
        expect(failedRetry).toMatchObject({
            status: 'failed',
            reason: expect.stringContaining('comparison renderer unavailable'),
        });
        if (failedRetry.status !== 'failed') {
            throw new Error(`Expected failed render retry, received ${failedRetry.status}`);
        }
        expect(failedRetry.reason).toContain(failedJob.jobId);

        // The retry attempts the one missing job exactly once, not the whole
        // approved set and not the missing job twice.
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(failedRetryCallIndex + 1);
        expect(runtimeMocks.renderOffline.mock.calls[failedRetryCallIndex]?.[0]).toMatchObject({
            durationBeats: failedJob.endBeat - failedJob.startBeat,
            sampleRate: failedJob.sampleRate,
            startBeat: failedJob.startBeat,
            tailSeconds: failedJob.tailSeconds,
        });
        expect(trackStore.value?.tracks).toEqual(committedTracks);
        expect(undoStore.value?.past).toHaveLength(10);
        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'executed',
            followUpStatus: 'retryable',
        });
        runtimeMocks.renderOffline.mockResolvedValue(createTestAudioBuffer());

        const completionPersistence = vi
            .spyOn(agentRunLifecycle, 'completePendingEffectContinuation')
            .mockImplementationOnce(() => {
                throw new Error('continuation persistence unavailable');
            });
        const finalizedRetryCallIndex = runtimeMocks.renderOffline.mock.calls.length;
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            reason: 'continuation persistence unavailable',
        });

        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(finalizedRetryCallIndex + 1);
        expect(runtimeMocks.renderOffline.mock.calls[finalizedRetryCallIndex]?.[0]).toMatchObject({
            durationBeats: failedJob.endBeat - failedJob.startBeat,
            sampleRate: failedJob.sampleRate,
            startBeat: failedJob.startBeat,
            tailSeconds: failedJob.tailSeconds,
        });
        expect(getAgentSectionRenderArtifacts().map((artifact) => artifact.sectionId)).toEqual([
            'section-verse-one',
            'section-chorus-one',
        ]);
        expect(getAgentSectionRenderArtifacts()).toContainEqual(
            expect.objectContaining({
                endBeat: failedJob.endBeat,
                jobId: failedJob.jobId,
                sectionId: failedJob.sectionId,
                sectionName: failedJob.sectionName,
                startBeat: failedJob.startBeat,
            })
        );
        expect(trackStore.value?.tracks).toEqual(committedTracks);
        expect(undoStore.value?.past).toHaveLength(10);
        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'executed',
            followUpStatus: 'retryable',
            error: 'continuation persistence unavailable',
        });
        const finalizedConfirmation = getPendingActionConfirmation(confirmation.id);
        const finalizedRun = agentRunLifecycle.get(committedConfirmation.runId);
        const finalizedContinuation = finalizedRun?.pendingEffectContinuations.find(
            ({ batchId }) => batchId === committedConfirmation.groupId
        );
        const finalizedTrackedReceipt = finalizedRun?.receipts.find(
            ({ workId }) => workId === committedConfirmation.groupId
        );
        if (
            !finalizedConfirmation ||
            !finalizedRun ||
            !finalizedContinuation ||
            !finalizedTrackedReceipt ||
            finalizedRun.revisions.committed === null
        ) {
            throw new Error('Expected finalized receipt and retained continuation');
        }
        agentRunLifecycle.recordCommittedWork({
            runId: committedConfirmation.runId,
            workId: finalizedTrackedReceipt.workId,
            receiptIdentity: `${finalizedTrackedReceipt.receiptIdentity}:graft`,
            revertGroupId: finalizedTrackedReceipt.revertGroupId ?? undefined,
            committedAt: finalizedTrackedReceipt.committedAt,
            committedRevision: finalizedRun.revisions.committed,
            completesRun: false,
        });
        agentRunLifecycle.recordPendingEffectContinuation({
            runId: committedConfirmation.runId,
            continuation: {
                ...finalizedContinuation,
                receiptIdentity: `${finalizedContinuation.receiptIdentity}:graft`,
            },
        });
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
        });
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(finalizedRetryCallIndex + 1);
        expect(trackStore.value?.tracks).toEqual(committedTracks);
        expect(undoStore.value?.past).toHaveLength(10);

        agentRunLifecycle.recordPendingEffectContinuation({
            runId: committedConfirmation.runId,
            continuation: finalizedContinuation,
        });
        agentRunLifecycle.recordCommittedWork({
            runId: committedConfirmation.runId,
            workId: finalizedTrackedReceipt.workId,
            receiptIdentity: finalizedTrackedReceipt.receiptIdentity,
            revertGroupId: finalizedTrackedReceipt.revertGroupId ?? undefined,
            committedAt: finalizedTrackedReceipt.committedAt,
            committedRevision: finalizedRun.revisions.committed,
            completesRun: false,
        });
        replacePendingActionConfirmationForTest(finalizedConfirmation);
        completionPersistence.mockRestore();
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toEqual({
            status: 'executed',
        });

        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(finalizedRetryCallIndex + 1);
        expect(trackStore.value?.tracks).toEqual(committedTracks);
        expect(undoStore.value?.past).toHaveLength(10);
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation.id)
        ).toMatchObject({
            pendingActionConfirmationStatus: 'executed',
            pendingActionFollowUpStatus: 'complete',
            content: expect.stringContaining(
                'All section render artifacts are complete; project actions were not replayed'
            ),
        });
        expect(
            agentRunLifecycle
                .get(committedConfirmation.runId)
                ?.pendingEffectContinuations.filter(({ batchId }) => batchId === committedConfirmation.groupId)
        ).toEqual([]);
        expect(
            (readAgentRunState().pendingEffectRecoveryLedger ?? []).filter(
                ({ runId, batchId }) =>
                    runId === committedConfirmation.runId && batchId === committedConfirmation.groupId
            )
        ).toEqual([]);

        await undo();

        expect(trackStore.value?.tracks.some((track) => track.name === 'Drum Bus')).toBe(false);
        expect(trackStore.value?.tracks.some((track) => track.name === 'Parallel Compression')).toBe(false);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
    });

    it('keeps the render retry available when the durable commit evidence cannot be read', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        runtimeMocks.renderOffline.mockImplementation((options: { startBeat?: number }) => {
            if (options.startBeat === 16) {
                return Promise.reject(new Error('comparison renderer unavailable'));
            }
            return Promise.resolve(createTestAudioBuffer());
        });
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            durableCommit: true,
        });
        const committedConfirmation = getPendingActionConfirmation(confirmation.id);
        const approvedBatch = committedConfirmation?.approvalSnapshot.commandBatch;
        if (!committedConfirmation || !approvedBatch) {
            throw new Error('Expected committed retry confirmation');
        }
        expect(committedConfirmation).toMatchObject({ status: 'failed', followUpStatus: 'retryable' });
        // Route the replay probe past the project checkpoint into the durable
        // port lookup, the same indirection the durable-receipt fixtures use.
        const serializedBatch: unknown = JSON.parse(approvedBatch.serialized);
        if (!isRecord(serializedBatch) || typeof serializedBatch.idempotencyKey !== 'string') {
            throw new Error('Expected valid approved batch identity');
        }
        const lookupCandidate: PendingAppActionConfirmation = {
            ...committedConfirmation,
            approvalSnapshot: {
                ...committedConfirmation.approvalSnapshot,
                commandBatch: {
                    ...approvedBatch,
                    serialized: JSON.stringify({
                        ...serializedBatch,
                        idempotencyKey: `${serializedBatch.idempotencyKey}:unreadable-evidence`,
                    }),
                },
            },
        };
        replacePendingActionConfirmationForTest(lookupCandidate);
        const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: () => Promise.reject(new Error('idempotency store unavailable')),
            },
        });

        const unreadableEvidence = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(unreadableEvidence).toMatchObject({
            status: 'failed',
            reason: expect.stringContaining(
                'durable commit evidence for the retained render retry could not be read: idempotency store unavailable'
            ),
        });
        if (unreadableEvidence.status !== 'failed') {
            throw new Error(`Expected an unreadable-evidence failure, received ${unreadableEvidence.status}`);
        }
        expect(unreadableEvidence.reason).toContain('render retry remains available');
        expect(unreadableEvidence.reason).not.toContain('no longer matches');
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'failed',
            followUpStatus: 'retryable',
        });
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation.id)
        ).toMatchObject({
            pendingActionConfirmationStatus: 'failed',
            pendingActionFollowUpStatus: 'retryable',
            error: expect.stringContaining('could not be read'),
            content: expect.stringContaining('render retry remains available'),
        });

        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
            },
        });
        replacePendingActionConfirmationForTest(committedConfirmation);
        runtimeMocks.renderOffline.mockResolvedValue(createTestAudioBuffer());

        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toEqual({
            status: 'executed',
        });

        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'executed',
            followUpStatus: 'complete',
        });
    });

    it('arms no render retry when the durable receipt holds more than the exact render recovery effect', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        runtimeMocks.renderOffline.mockImplementation((options: { startBeat?: number }) => {
            if (options.startBeat === 16) {
                return Promise.reject(new Error('comparison renderer unavailable'));
            }
            return Promise.resolve(createTestAudioBuffer());
        });
        runtimeMocks.setSend.mockImplementation(() => {
            throw new Error('send engine unavailable');
        });
        try {
            const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

            if (result.status !== 'failed' || !('effects' in result)) {
                throw new Error(`Expected a durable partial commit, received ${result.status}`);
            }
            expect(result.durableCommit).toBe(true);
            expect(result.effects).toHaveLength(2);
            expect(result.effects).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ operation: 'addSend', state: 'pending' }),
                    expect.objectContaining({
                        kind: 'external-effect',
                        operation: 'renderProjectSections',
                        remediation: 'reconcile',
                        state: 'pending',
                    }),
                ])
            );
            expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
                status: 'failed',
                followUpStatus: null,
                followUpProjectRevision: null,
            });
            const message = chatStore.value?.messages.find(
                (entry) => entry.pendingActionConfirmationId === confirmation.id
            );
            expect(message?.pendingActionFollowUpStatus).not.toBe('retryable');
            expect(message?.content ?? '').not.toContain('Retry missing renders below');
            const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;

            await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toEqual({
                status: 'not_pending',
                currentStatus: 'failed',
            });
            expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
        } finally {
            runtimeMocks.setSend.mockReset();
        }
    });

    it('does not treat matching section render artifacts from a stale project revision as complete', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const renderAction = confirmation?.approvalSnapshot.actions.find(
            (action) => action.type === 'renderProjectSections'
        );
        const jobs = renderAction?.type === 'renderProjectSections' ? renderAction.payload.jobs : undefined;
        if (!confirmation || !jobs) {
            throw new Error('Expected materialized EX-11 render jobs');
        }
        const sourceRevision = confirmation.projectRevision;
        if (sourceRevision === null) {
            throw new Error('Expected project revision for materialized EX-11 render jobs');
        }
        await retryAgentProjectSectionRenders({
            approvedJobs: jobs,
            jobs,
            sourceRevision,
        });
        expect(getAgentSectionRenderArtifacts()).toEqual(
            jobs.map((job) =>
                expect.objectContaining({
                    endBeat: job.endBeat,
                    jobId: job.jobId,
                    sampleRate: job.sampleRate,
                    sectionId: job.sectionId,
                    sectionName: job.sectionName,
                    sourceRevision: confirmation.projectRevision,
                    startBeat: job.startBeat,
                    tailSeconds: job.tailSeconds,
                })
            )
        );
        const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;

        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            durableCommit: true,
        });

        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'failed',
            followUpStatus: 'retryable',
            followUpProjectRevision: expect.any(String),
        });
        expect(getPendingActionConfirmation(confirmation.id)?.followUpProjectRevision).not.toBe(
            confirmation.projectRevision
        );
    });

    it('rejects a current-revision graft that is not bound to the durable agent run', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        runtimeMocks.renderOffline.mockImplementation((options: { startBeat?: number }) => {
            if (options.startBeat === 16) {
                return Promise.reject(new Error('comparison renderer unavailable'));
            }
            return Promise.resolve(createTestAudioBuffer());
        });
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            durableCommit: true,
        });
        const committedConfirmation = getPendingActionConfirmation(confirmation.id);
        if (!committedConfirmation?.followUpProjectRevision || !trackStore.value) {
            throw new Error('Expected retryable committed confirmation');
        }
        const durableCommittedRevision = agentRunLifecycle.get(confirmation.runId)?.revisions.committed;
        expect(durableCommittedRevision).toBe(committedConfirmation.followUpProjectRevision);
        trackStore.set({
            ...trackStore.value,
            tracks: trackStore.value.tracks.map((track) =>
                track.id === 'track-bass' ? { ...track, name: `${track.name} changed` } : track
            ),
        });
        flushFixtureStorageOwner('tracks');
        const currentRevision = captureProjectRevision();
        expect(currentRevision).not.toBe(durableCommittedRevision);
        replacePendingActionConfirmationForTest({
            ...committedConfirmation,
            followUpProjectRevision: currentRevision,
        });
        const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;

        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toEqual({
            status: 'failed',
            reason: 'The retained render retry proof no longer matches the committed project batch.',
        });

        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
        expect(agentRunLifecycle.get(confirmation.runId)?.revisions.committed).toBe(durableCommittedRevision);
    });

    it('fails closed when retry eligibility changes during durable receipt lookup', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        runtimeMocks.renderOffline.mockImplementation((options: { startBeat?: number }) => {
            if (options.startBeat === 16) {
                return Promise.reject(new Error('comparison renderer unavailable'));
            }
            return Promise.resolve(createTestAudioBuffer());
        });
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            durableCommit: true,
        });
        const committedConfirmation = getPendingActionConfirmation(confirmation.id);
        const approvedBatch = committedConfirmation?.approvalSnapshot.commandBatch;
        if (!committedConfirmation || !approvedBatch) {
            throw new Error('Expected committed retry confirmation');
        }
        const durableReceipt = await getVersionedCommandBatchIdempotentReplay({
            authority: approvedBatch.authority,
            serialized: approvedBatch.serialized,
        });
        const serializedBatch: unknown = JSON.parse(approvedBatch.serialized);
        const records: unknown = JSON.parse(localStorage.getItem('sourdaw:command-batch-idempotency:v1') ?? '[]');
        if (
            !durableReceipt ||
            !isRecord(serializedBatch) ||
            typeof serializedBatch.idempotencyKey !== 'string' ||
            typeof serializedBatch.projectId !== 'string' ||
            !Array.isArray(records)
        ) {
            throw new Error('Expected configurable durable idempotency fixture');
        }
        const idempotencyKey = `${serializedBatch.idempotencyKey}:deferred-lookup`;
        localStorage.setItem(
            'sourdaw:command-batch-idempotency:v1',
            JSON.stringify([
                ...records,
                {
                    schemaVersion: 1,
                    projectId: serializedBatch.projectId,
                    idempotencyKey,
                    contentHash: durableReceipt.contentHash,
                    state: 'complete',
                    serializedReceipt: JSON.stringify(durableReceipt),
                    updatedAt: Date.now(),
                },
            ])
        );
        const retryCandidate: PendingAppActionConfirmation = {
            ...committedConfirmation,
            approvalSnapshot: {
                ...committedConfirmation.approvalSnapshot,
                commandBatch: {
                    ...approvedBatch,
                    serialized: JSON.stringify({ ...serializedBatch, idempotencyKey }),
                },
            },
        };
        replacePendingActionConfirmationForTest(retryCandidate);
        const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;
        const invalidatedLookup = deferNextIdempotencyLookup();

        const pendingRetry = confirmPendingChatActions({ confirmationId: confirmation.id });
        await invalidatedLookup.lookupStarted;
        replacePendingActionConfirmationForTest({ ...retryCandidate, status: 'invalidated' });
        invalidatedLookup.releaseLookup();

        await expect(pendingRetry).resolves.toEqual({ status: 'not_pending', currentStatus: 'invalidated' });
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);

        replacePendingActionConfirmationForTest(retryCandidate);
        const missingLookup = deferNextIdempotencyLookup();
        const pendingMissingRetry = confirmPendingChatActions({ confirmationId: confirmation.id });
        await missingLookup.lookupStarted;
        clearPendingActionConfirmations();
        missingLookup.releaseLookup();

        await expect(pendingMissingRetry).resolves.toEqual({ status: 'missing' });
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
    });

    it('does not execute a proposal that stops being proposed during durable receipt lookup', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected proposed EX-11 confirmation');
        }
        const tracksBeforeConfirmation = structuredClone(trackStore.value?.tracks ?? []);
        const undoCount = undoStore.value?.past.length ?? 0;
        const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;
        const proposedLookup = deferNextIdempotencyLookup();

        const pendingConfirmation = confirmPendingChatActions({ confirmationId: confirmation.id });
        await proposedLookup.lookupStarted;
        replacePendingActionConfirmationForTest({ ...confirmation, status: 'cancelled' });
        proposedLookup.releaseLookup();

        await expect(pendingConfirmation).resolves.toEqual({ status: 'not_pending', currentStatus: 'cancelled' });
        expect(trackStore.value?.tracks).toEqual(tracksBeforeConfirmation);
        expect(undoStore.value?.past).toHaveLength(undoCount);
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
    });

    it('synchronizes completed retry state when every render artifact already exists', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        runtimeMocks.renderOffline.mockImplementation((options: { startBeat?: number }) => {
            if (options.startBeat === 16) {
                return Promise.reject(new Error('comparison renderer unavailable'));
            }
            return Promise.resolve(createTestAudioBuffer());
        });
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            durableCommit: true,
        });
        const committedConfirmation = getPendingActionConfirmation(confirmation.id);
        const renderAction = committedConfirmation?.approvalSnapshot.actions.find(
            (action) => action.type === 'renderProjectSections'
        );
        const missingJob = renderAction?.type === 'renderProjectSections' ? renderAction.payload.jobs?.[1] : undefined;
        if (!committedConfirmation?.followUpProjectRevision || !missingJob) {
            throw new Error('Expected retryable missing render evidence');
        }
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation.id)
        ).toMatchObject({
            pendingActionConfirmationStatus: 'failed',
            pendingActionFollowUpStatus: 'retryable',
        });
        runtimeMocks.renderOffline.mockResolvedValue(createTestAudioBuffer());
        const sourceRevision = committedConfirmation.followUpProjectRevision;
        if (sourceRevision === null) {
            throw new Error('Expected retryable follow-up project revision');
        }
        await retryAgentProjectSectionRenders({
            approvedJobs: [missingJob],
            jobs: [missingJob],
            sourceRevision,
        });
        const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;

        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toEqual({
            status: 'executed',
        });

        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'executed',
            followUpStatus: 'complete',
            error: null,
        });
        const message = chatStore.value?.messages.find(
            (candidate) => candidate.pendingActionConfirmationId === confirmation.id
        );
        expect(message).toMatchObject({
            pendingActionConfirmationStatus: 'executed',
            pendingActionFollowUpStatus: 'complete',
            content: expect.stringContaining('All section render artifacts are complete'),
        });
        expect(message?.error).toBeUndefined();
        expect(
            agentRunLifecycle
                .get(committedConfirmation.runId)
                ?.pendingEffectContinuations.filter(({ batchId }) => batchId === committedConfirmation.groupId)
        ).toEqual([]);
        expect(
            (readAgentRunState().pendingEffectRecoveryLedger ?? []).filter(
                ({ runId, batchId }) =>
                    runId === committedConfirmation.runId && batchId === committedConfirmation.groupId
            )
        ).toEqual([]);
    });

    it('keeps persistent chat retry state synchronized when render retry exceeds budget', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        runtimeMocks.renderOffline.mockImplementation((options: { startBeat?: number }) => {
            if (options.startBeat === 16) {
                return Promise.reject(new Error('comparison renderer unavailable'));
            }
            return Promise.resolve(createTestAudioBuffer());
        });
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            durableCommit: true,
        });
        const durableRun = agentRunLifecycle.get(confirmation.runId);
        const durableReceiptEntry = durableRun?.receipts.find((receipt) => receipt.workId === confirmation.groupId);
        const durableContinuation = durableRun?.pendingEffectContinuations.find(
            (continuation) => continuation.batchId === confirmation.groupId
        );
        if (!durableRun?.revisions.committed || !durableReceiptEntry || !durableContinuation) {
            throw new Error('Expected durable retry evidence before replacing the run budget');
        }
        agentRunLifecycle.clear();
        agentRunLifecycle.create({
            runId: confirmation.runId,
            request: EX11_PROMPT,
            mode: 'macro',
            createdRevision: confirmation.projectRevision,
            budgets: { limits: { maxRenderJobs: 0 }, consumed: {} },
        });
        agentRunLifecycle.recordCommittedWork({
            runId: confirmation.runId,
            workId: durableReceiptEntry.workId,
            receiptIdentity: durableReceiptEntry.receiptIdentity,
            committedRevision: durableRun.revisions.committed,
            completesRun: false,
        });
        agentRunLifecycle.recordPendingEffectContinuation({
            runId: confirmation.runId,
            continuation: durableContinuation,
        });
        const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;

        const deniedRetry = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(deniedRetry).toEqual({
            status: 'failed',
            reason: 'The missing section render retry exceeds the user budget for maxRenderJobs.',
        });
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'executed',
            followUpStatus: 'retryable',
            error: 'The missing section render retry exceeds the user budget for maxRenderJobs.',
        });
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation.id)
        ).toMatchObject({
            pendingActionConfirmationStatus: 'executed',
            pendingActionFollowUpStatus: 'retryable',
            error: 'The missing section render retry exceeds the user budget for maxRenderJobs.',
            content: expect.stringMatching(/project changes remain committed.*renders were not retried.*budget/iu),
        });
    });

    it('keeps grouped undo retryable when a collaborator changes the parallel fader', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        await confirmPendingChatActions({ confirmationId: confirmation.id });
        const parallelAction = confirmation.actions.find(
            (action) => action.type === 'createBus' && action.payload.name === 'Parallel Compression'
        );
        if (parallelAction?.type !== 'createBus' || !parallelAction.payload.busId) {
            throw new Error('Expected EX-11 Parallel Compression identity');
        }
        const parallelBusId = parallelAction.payload.busId;
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === parallelBusId ? { ...track, gain: 0.42 } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        const collaboratorState = structuredClone(trackStore.value?.tracks ?? []);
        const artifactIds = getAgentSectionRenderArtifacts().map((artifact) => artifact.jobId);

        await undo();

        expect(trackStore.value?.tracks).toEqual(collaboratorState);
        expect(getAgentSectionRenderArtifacts().map((artifact) => artifact.jobId)).toEqual(artifactIds);
        expect(undoStore.value?.past).toHaveLength(10);
        expect(undoStore.value?.future).toEqual([]);

        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === parallelBusId ? { ...track, gain: 10 ** (-1.5 / 20) } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        await undo();
        expect(trackStore.value?.tracks.some((track) => track.id === parallelBusId)).toBe(false);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
    });

    it('grounds, confirms, commits, receipts, undoes, and redoes the exact protected routing request', async () => {
        const unchangedBefore = structuredClone([getTrack('track-parallel'), getTrack('track-room')]);

        await sendChatMessage(PROMPT);

        const providerRequest = vi.mocked(generateWebLlmCompletion).mock.calls[0]?.[1];
        expect(providerRequest).toContain(PROMPT);
        expect(providerRequest).toContain('track-kick');
        expect(providerRequest).toContain('track-snare');
        expect(providerRequest).toContain('track-hats');
        expect(providerRequest).toContain('Parallel Compression');

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation?.actions).toHaveLength(4);
        const busAction = confirmation?.actions[0];
        if (busAction?.type !== 'createBus' || !busAction.payload.busId) {
            throw new Error('Expected one app-owned Drum Bus identity');
        }
        const busId = busAction.payload.busId;
        expect(busId).toMatch(/^bus-ai-/u);
        expect(confirmation?.actions).toEqual([
            { type: 'createBus', payload: { name: 'Drum Bus', busId } },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-kick', outputId: busId, expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-snare', outputId: busId, expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-hats', outputId: busId, expectedOutputId: 'master' },
            },
        ]);
        expect(confirmation).toMatchObject({
            risk: { level: 'authority-sensitive' },
            protectedUnchanged: [{ id: 'track-parallel', name: 'Parallel Compression' }],
        });
        const proposal = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(proposal?.content).toContain(`Create bus "Drum Bus" (${busId})`);
        expect(proposal?.content).toContain(`Route "Kick" (track-kick) from master to "Drum Bus" (${busId})`);
        expect(proposal?.content).toContain('Risk: authority-sensitive');
        expect(proposal?.content).toContain('Protected unchanged: "Parallel Compression" (track-parallel)');

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });

        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain(`Route "Kick" (track-kick) from master to "Drum Bus" (${busId})`);
        expect(receipt?.content).toContain(`Route "Snare" (track-snare) from master to "Drum Bus" (${busId})`);
        expect(receipt?.content).toContain(`Route "Hats" (track-hats) from master to "Drum Bus" (${busId})`);
        expect(receipt?.content).toContain(`Affected IDs: ${busId}, track-kick`);
        expect(receipt?.content).toContain('Outcome: committed');
        expect(receipt?.content).toContain('Protected unchanged: "Parallel Compression" (track-parallel)');

        expect(getTrack('track-kick').outputId).toBe(busId);
        expect(getTrack('track-snare').outputId).toBe(busId);
        expect(getTrack('track-hats').outputId).toBe(busId);
        expect([getTrack('track-parallel'), getTrack('track-room')]).toEqual(unchangedBefore);
        expect(getPendingActionConfirmation(confirmation?.id ?? '')?.executedActions).toEqual([
            expect.objectContaining({ actionType: 'createBus', affectedIds: [busId], outcome: 'committed' }),
            expect.objectContaining({
                actionType: 'setTrackOutput',
                affectedIds: [busId, 'track-kick'],
                outcome: 'committed',
            }),
            expect.objectContaining({
                actionType: 'setTrackOutput',
                affectedIds: [busId, 'track-snare'],
                outcome: 'committed',
            }),
            expect.objectContaining({
                actionType: 'setTrackOutput',
                affectedIds: [busId, 'track-hats'],
                outcome: 'committed',
            }),
        ]);
        expect(undoStore.value?.past).toHaveLength(4);

        await undo();

        expect(trackStore.value?.tracks.some((track) => track.id === busId)).toBe(false);
        expect(['track-kick', 'track-snare', 'track-hats'].map((id) => getTrack(id).outputId)).toEqual([
            'master',
            'master',
            'master',
        ]);
        expect([getTrack('track-parallel'), getTrack('track-room')]).toEqual(unchangedBefore);

        await redo();

        expect(trackStore.value?.tracks.filter((track) => track.id === busId)).toHaveLength(1);
        expect(['track-kick', 'track-snare', 'track-hats'].map((id) => getTrack(id).outputId)).toEqual([
            busId,
            busId,
            busId,
        ]);
        expect([getTrack('track-parallel'), getTrack('track-room')]).toEqual(unchangedBefore);
    });

    it('grounds the hosted-provider fixture to the same actions and terminal receipt', async () => {
        runtimeMocks.backend.value = 'cloud';

        await sendChatMessage(PROMPT);

        const providerRequest = getHostedRequestBody();
        expect(providerRequest).toContain(PROMPT);
        expect(providerRequest).toContain('track-kick');
        expect(providerRequest).toContain('track-snare');
        expect(providerRequest).toContain('track-hats');
        expect(providerRequest).toContain('Parallel Compression');
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const busAction = confirmation?.actions[0];
        if (busAction?.type !== 'createBus' || !busAction.payload.busId) {
            throw new Error('Expected one app-owned hosted-provider Drum Bus identity');
        }
        const busId = busAction.payload.busId;
        expect(confirmation?.actions).toEqual([
            { type: 'createBus', payload: { name: 'Drum Bus', busId } },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-kick', outputId: busId, expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-snare', outputId: busId, expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-hats', outputId: busId, expectedOutputId: 'master' },
            },
        ]);

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });

        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain(`Route "Kick" (track-kick) from master to "Drum Bus" (${busId})`);
        expect(receipt?.content).toContain(`Affected IDs: ${busId}, track-kick`);
        expect(receipt?.content).toContain('Outcome: committed');
        expect(receipt?.content).toContain('Protected unchanged: "Parallel Compression" (track-parallel)');
        expect(['track-kick', 'track-snare', 'track-hats'].map((id) => getTrack(id).outputId)).toEqual([
            busId,
            busId,
            busId,
        ]);
    });

    it('routes a semantic paraphrase to the complete drum-routing capability', async () => {
        setMf01Project();
        useMf01WebLlmFixture();
        await sendChatMessage(MF01_PARAPHRASE);
        expect(chatStore.value?.messages.some((message) => message.pendingActionConfirmationId)).toBe(true);
    });

    it('grounds the complete dynamic drum scope into an existing Drum Bus for MF-01', async () => {
        setMf01Project();
        useMf01WebLlmFixture();
        const unchangedBefore = structuredClone([getTrack('track-parallel'), getTrack('track-bass')]);
        ensureRealTrackStrips(['track-kick', 'track-snare', 'track-hats', 'track-room', 'bus-drums']);
        engineDeltaSpy = vi.spyOn(audioEngineUseCases, 'applyRuntimeGraphDelta');

        await sendChatMessage(MF01_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation?.actions).toEqual([
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-kick', outputId: 'bus-drums', expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-snare', outputId: 'bus-drums', expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-hats', outputId: 'bus-drums', expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-room', outputId: 'bus-drums', expectedOutputId: 'master' },
            },
        ]);
        expect(confirmation?.protectedUnchanged).toEqual([
            { id: 'track-parallel', name: 'Parallel Compression Return' },
        ]);
        expect(confirmation?.risk).toMatchObject({ level: 'authority-sensitive' });
        const proposal = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(proposal?.content).toContain('Route "Kick" (track-kick) from master to "Drum Bus" (bus-drums)');
        expect(proposal?.content).toContain('Route "Drum Room" (track-room) from master to "Drum Bus" (bus-drums)');
        expect(proposal?.content).toContain('Protected unchanged: "Parallel Compression Return" (track-parallel)');

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });

        expect(['track-kick', 'track-snare', 'track-hats', 'track-room'].map((id) => getTrack(id).outputId)).toEqual([
            'bus-drums',
            'bus-drums',
            'bus-drums',
            'bus-drums',
        ]);
        expect([getTrack('track-parallel'), getTrack('track-bass')]).toEqual(unchangedBefore);
        // Proves the routing reached the engine: `finalizeRuntimeEffect` only calls
        // the mocked `engineSetTrackOutput` for a toaster-pad-bound track (never
        // true here — `resolveToasterPadBinding` is always mocked to `null`), so
        // ordinary routing's real, observable engine seam is `applyRuntimeGraphDelta`.
        if (!engineDeltaSpy) {
            throw new Error('Expected the applyRuntimeGraphDelta spy');
        }
        const engineCalls = getSetTrackOutputEngineCalls(engineDeltaSpy);
        expect(engineCalls.map((call) => [call.sourceId, call.targetId])).toEqual([
            ['track-kick', 'bus-drums'],
            ['track-snare', 'bus-drums'],
            ['track-hats', 'bus-drums'],
            ['track-room', 'bus-drums'],
        ]);
        expect(engineCalls.every((call) => isRecord(call.result) && call.result.acceptance === 'accepted')).toBe(true);
        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain('Route "Snare" (track-snare) from master to "Drum Bus" (bus-drums)');
        expect(receipt?.content).toContain('Route "Hats" (track-hats) from master to "Drum Bus" (bus-drums)');
        expect(receipt?.content).toContain('Affected IDs: bus-drums, track-kick');
        expect(receipt?.content).toContain('Affected IDs: bus-drums, track-snare');
        expect(receipt?.content).toContain('Affected IDs: bus-drums, track-hats');
        expect(receipt?.content).toContain('Affected IDs: bus-drums, track-room');
        expect(receipt?.content).toContain('Outcome: committed');
        expect(receipt?.content).toContain('Protected unchanged: "Parallel Compression Return" (track-parallel)');
        expect(getPendingActionConfirmation(confirmation?.id ?? '')?.executedActions).toHaveLength(4);
        expect(undoStore.value?.past).toHaveLength(4);

        await undo();
        expect(['track-kick', 'track-snare', 'track-hats', 'track-room'].map((id) => getTrack(id).outputId)).toEqual([
            'master',
            'master',
            'master',
            'master',
        ]);
        expect([getTrack('track-parallel'), getTrack('track-bass')]).toEqual(unchangedBefore);

        await redo();
        expect(['track-kick', 'track-snare', 'track-hats', 'track-room'].map((id) => getTrack(id).outputId)).toEqual([
            'bus-drums',
            'bus-drums',
            'bus-drums',
            'bus-drums',
        ]);
        expect([getTrack('track-parallel'), getTrack('track-bass')]).toEqual(unchangedBefore);
    });

    it('MF-02 Create a parallel-compression bus fed post-fader from the Drum Bus at -12 dB', async () => {
        const drums = createTrack('bus-drums', 'Drum Bus', 'bus');
        const kick = { ...createTrack('track-kick', 'Kick'), outputId: drums.id };
        const room = createTrack('track-room', 'Drum Room');
        trackStore.set({ tracks: [drums, kick, room], selectedTrackId: null, ghostClips: [] });
        settleFixtureProjectWrites();
        const projectBefore = structuredClone(getCrdtDoc('root'));
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                asCommandBatchProposal([
                    { name: 'createBus', arguments: { name: 'Parallel Compression', binding: 'parallel' } },
                    {
                        name: 'addDevice',
                        arguments: { trackId: '$parallel', deviceType: 'builtin-compressor' },
                    },
                    {
                        name: 'addSend',
                        arguments: { trackId: drums.id, busId: '$parallel', levelDb: -12, preFader: false },
                    },
                ])
            )
        );

        await sendChatMessage('Create a parallel-compression bus fed post-fader from the Drum Bus at -12 dB');

        const confirmationId = chatStore.value?.messages.at(-1)?.pendingActionConfirmationId ?? '';
        const confirmation = getPendingActionConfirmation(confirmationId);
        expect(confirmation?.risk).toMatchObject({ level: 'authority-sensitive' });
        expect(confirmation?.actions.map((action) => action.type)).toEqual(['createBus', 'addDevice', 'addSend']);
        expect(getCrdtDoc('root')).toEqual(projectBefore);
        expect(trackStore.value?.tracks).toEqual([drums, kick, room]);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(runtimeMocks.setSend).not.toHaveBeenCalled();

        await expect(confirmPendingChatActions({ confirmationId })).resolves.toEqual({ status: 'executed' });

        const parallel = trackStore.value?.tracks.find((track) => track.name === 'Parallel Compression');
        if (!parallel) {
            throw new Error('Expected a committed Parallel Compression bus');
        }
        expect(parallel).toMatchObject({
            kind: 'bus',
            outputId: 'master',
            gain: 0.8,
            devices: [{ type: 'builtin-compressor' }],
            sends: [],
        });
        const send = { busId: parallel.id, level: 10 ** (-12 / 20), preFader: false };
        const expectedTracks = [{ ...drums, sends: [send] }, kick, room, parallel];
        expect(trackStore.value?.tracks).toEqual(expectedTracks);
        expect(getCrdtDoc<{ tracks: { tracks: Track[] } }>('root')?.tracks.tracks).toEqual(expectedTracks);
        expect(runtimeMocks.setSend.mock.calls).toEqual([[drums.id, parallel.id, send.level, false]]);
        expect(runtimeMocks.renderOffline).not.toHaveBeenCalled();
        expect(getPendingActionConfirmation(confirmationId)?.executedActions).toHaveLength(3);
    });

    it('MF-04 Lower the parallel-compression bus by 1.5 dB', async () => {
        const parallel = { ...createTrack('bus-parallel', 'Parallel Compression', 'bus'), gain: 0.6 };
        const drums = {
            ...createTrack('bus-drums', 'Drum Bus', 'bus'),
            sends: [{ busId: parallel.id, level: 10 ** (-12 / 20), preFader: false }],
        };
        const room = createTrack('track-room', 'Drum Room');
        trackStore.set({ tracks: [drums, parallel, room], selectedTrackId: null, ghostClips: [] });
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                asCommandBatchProposal([{ name: 'setTrackGain', arguments: { trackId: parallel.id, deltaDb: -1.5 } }])
            )
        );

        const receipt = await sendChatMessage('Lower the parallel-compression bus by 1.5 dB');

        const gain = parallel.gain * 10 ** (-1.5 / 20);
        expect(getTrack(parallel.id).gain).toBeCloseTo(gain, 12);
        const expectedTracks = [drums, { ...parallel, gain: getTrack(parallel.id).gain }, room];
        expect(trackStore.value?.tracks).toEqual(expectedTracks);
        expect(getCrdtDoc('root')).toMatchObject({ tracks: { tracks: expectedTracks } });
        expect(chatStore.value?.messages.some((message) => message.pendingActionConfirmationId)).toBe(false);
        expect(receipt).toMatchObject({
            outcome: 'committed',
            commandOutcomes: [{ operation: 'setTrackGain', affectedIds: [parallel.id], outcome: 'committed' }],
        });
        expect(runtimeMocks.setTrackGain.mock.calls).toEqual([[parallel.id, getTrack(parallel.id).gain]]);
        expect(runtimeMocks.setSend).not.toHaveBeenCalled();
        expect(runtimeMocks.renderOffline).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it('projects standard Bass Drum, BD, and OH roles without routing bass instruments', async () => {
        trackStore.set({
            tracks: [
                createTrack('track-bass-drum', 'Bass Drum'),
                createTrack('track-bd', 'BD'),
                createTrack('track-oh', 'OH'),
                createTrack('track-bass', 'Bass DI'),
                createTrack('track-parallel', 'Parallel Compression Return'),
                createTrack('bus-drums', 'Drum Bus', 'bus'),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        useMf01WebLlmFixture();

        await sendChatMessage(MF01_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'setTrackOutput' ? [action.payload.trackId] : []
            )
        ).toEqual(['track-bass-drum', 'track-bd', 'track-oh']);
        expect(confirmation?.affectedIds).not.toContain('track-bass');
    });

    it('routes a kit with a "Drums (Room)" track instead of refusing it as ambiguous', async () => {
        trackStore.set({
            tracks: [
                createTrack('track-kick', 'Kick'),
                createTrack('track-drums-room', 'Drums (Room)'),
                createTrack('track-parallel', 'Parallel Compression Return'),
                createTrack('bus-drums', 'Drum Bus', 'bus'),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        useMf01WebLlmFixture();

        await sendChatMessage(MF01_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'setTrackOutput' ? [action.payload.trackId] : []
            )
        ).toEqual(['track-kick', 'track-drums-room']);
    });

    it('routes a kit with a "Bass Drum Room" track instead of refusing it as ambiguous', async () => {
        trackStore.set({
            tracks: [
                createTrack('track-kick', 'Kick'),
                createTrack('track-bass-drum-room', 'Bass Drum Room'),
                createTrack('track-parallel', 'Parallel Compression Return'),
                createTrack('bus-drums', 'Drum Bus', 'bus'),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        useMf01WebLlmFixture();

        await sendChatMessage(MF01_PROMPT);

        const message = chatStore.value?.messages.find((candidate) => candidate.pendingActionConfirmationId);
        const confirmation = getPendingActionConfirmation(message?.pendingActionConfirmationId ?? '');
        expect(chatStore.value?.messages.at(-1)?.content).not.toContain('MF-01 track role is ambiguous');
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'setTrackOutput' ? [action.payload.trackId] : []
            )
        ).toEqual(['track-kick', 'track-bass-drum-room']);
    });

    it('routes the kit and protects a Bass Pad track, a keys-family part, instead of refusing', async () => {
        trackStore.set({
            tracks: [
                createTrack('track-kick', 'Kick'),
                createTrack('track-snare', 'Snare'),
                createTrack('track-bass-pad', 'Bass Pad'),
                createTrack('track-parallel', 'Parallel Compression Return'),
                createTrack('bus-drums', 'Drum Bus', 'bus'),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        useMf01WebLlmFixture();

        await sendChatMessage(MF01_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'setTrackOutput' ? [action.payload.trackId] : []
            )
        ).toEqual(['track-kick', 'track-snare']);
        expect(confirmation?.affectedIds).not.toContain('track-bass-pad');
    });

    it('routes Rim Click with the kit and protects Guide Vocal and String Bass instead of refusing', async () => {
        trackStore.set({
            tracks: [
                createTrack('track-kick', 'Kick'),
                createTrack('track-rim-click', 'Rim Click'),
                createTrack('track-guide-vocal', 'Guide Vocal'),
                createTrack('track-string-bass', 'String Bass'),
                createTrack('track-parallel', 'Parallel Compression Return'),
                createTrack('bus-drums', 'Drum Bus', 'bus'),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        useMf01WebLlmFixture();

        await sendChatMessage(MF01_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'setTrackOutput' ? [action.payload.trackId] : []
            )
        ).toEqual(['track-kick', 'track-rim-click']);
        expect(confirmation?.affectedIds).not.toContain('track-guide-vocal');
        expect(confirmation?.affectedIds).not.toContain('track-string-bass');
    });

    it('routes the kit and protects click, reference, strings and Hat Trick tracks instead of refusing', async () => {
        trackStore.set({
            tracks: [
                createTrack('track-kick', 'Kick'),
                createTrack('track-snare', 'Snare'),
                createTrack('track-click', 'Click'),
                createTrack('track-reference', 'Reference'),
                createTrack('track-strings', 'Strings'),
                createTrack('track-hat-trick', 'Hat Trick'),
                createTrack('track-parallel', 'Parallel Compression Return'),
                createTrack('bus-drums', 'Drum Bus', 'bus'),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        useMf01WebLlmFixture();

        await sendChatMessage(MF01_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'setTrackOutput' ? [action.payload.trackId] : []
            )
        ).toEqual(['track-kick', 'track-snare']);
        for (const protectedId of ['track-click', 'track-reference', 'track-strings', 'track-hat-trick']) {
            expect(confirmation?.affectedIds).not.toContain(protectedId);
        }
    });

    // Hosted: a local turn is offered only the workflows whose capability data its message kept, and
    // this project publishes no drum routing capability, so only a hosted provider can select it.
    it('fails closed when an editable audio track has no application-owned role evidence', async () => {
        setMf01Project({ 'track-room': (track) => ({ ...track, name: 'Audio 1' }) });
        runtimeMocks.backend.value = 'cloud';
        runtimeMocks.fetch.mockImplementation(
            createTurnTrackedHostedResponder(
                () =>
                    withWorkflowCapabilitySelection(
                        'drum-routing',
                        asCommandBatchProposal(mf01ProviderPlan.slice(0, 3))
                    ),
                literalMetricIntakeTurn,
                // The rejection is correctable now, so the app gives the provider
                // one bounded repair round. Role evidence is application-owned:
                // the provider cannot manufacture it, so it re-proposes the same
                // routes and the app rejects the batch again — still failed shut,
                // with no proposal ever reaching confirmation.
                2
            )
        );

        await sendChatMessage(MF01_PROMPT);

        expect(chatStore.value?.messages.some((message) => message.pendingActionConfirmationId)).toBe(false);
        expect(chatStore.value?.messages.at(-1)?.content).toContain('MF-01 track role is ambiguous: track-room');
    });

    it.each(['webllm', 'cloud'] as const)(
        'sends %s the revision-bound app-owned MF-01 capability scope',
        async (backend) => {
            setMf01Project();
            runtimeMocks.backend.value = backend;
            if (backend === 'webllm') {
                useMf01WebLlmFixture();
            } else {
                useMf01HostedFixture();
            }

            await sendChatMessage(MF01_PROMPT);

            const providerMessage =
                backend === 'webllm'
                    ? runtimeMocks.generateWebLlmCompletion.mock.calls[0]?.[1]
                    : getHostedUserMessage(getHostedRequestBody());
            if (typeof providerMessage !== 'string') {
                throw new TypeError('Expected one MF-01 provider request message');
            }
            const context = getProviderContext(providerMessage);
            const capability = context.drumRoutingCapability;
            if (
                !isRecord(capability) ||
                !isRecord(capability.bus) ||
                !isRecord(capability.protectedReturn) ||
                !isRecord(capability.allowedAction) ||
                !Array.isArray(capability.candidateDrums) ||
                !Array.isArray(capability.protectedNonDrums)
            ) {
                throw new TypeError('Expected structured MF-01 capability');
            }
            expect(typeof context.projectRevision).toBe('string');
            expect(capability.baseRevision).toBe(context.projectRevision);
            expect(capability.bus).toMatchObject({ id: 'bus-drums', name: 'Drum Bus' });
            expect(capability.candidateDrums).toContainEqual(
                expect.objectContaining({
                    id: 'track-kick',
                    name: 'Kick',
                    kind: 'audio',
                    role: 'kick',
                    roleEvidence: 'canonical-role:kick:name-tags',
                    currentOutputId: 'master',
                    frozen: false,
                    locked: false,
                })
            );
            expect(capability.protectedReturn).toMatchObject({ id: 'track-parallel' });
            expect(capability.protectedNonDrums).toContainEqual(
                expect.objectContaining({ id: 'track-bass', name: 'Bass DI', kind: 'audio', role: 'bass' })
            );
            expect(capability.actionType).toBe('setTrackOutput');
            expect(capability.allowedAction).toMatchObject({
                exactTargetIds: ['track-kick', 'track-snare', 'track-hats', 'track-room'],
            });
        }
    );

    it('normalizes a reordered hosted MF-01 plan to the same exact action order and receipt', async () => {
        setMf01Project();
        runtimeMocks.backend.value = 'cloud';
        useMf01HostedFixture({ reverse: true });

        await sendChatMessage(MF01_PROMPT);

        expect(getHostedRequestBody()).toContain(MF01_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.map((action) => action.type === 'setTrackOutput' && action.payload.trackId)
        ).toEqual(['track-kick', 'track-snare', 'track-hats', 'track-room']);
        expect(confirmation?.protectedUnchanged).toEqual([
            { id: 'track-parallel', name: 'Parallel Compression Return' },
        ]);

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });
        expect(['track-kick', 'track-snare', 'track-hats', 'track-room'].map((id) => getTrack(id).outputId)).toEqual([
            'bus-drums',
            'bus-drums',
            'bus-drums',
            'bus-drums',
        ]);
        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain('Outcome: committed');
        expect(receipt?.content).toContain('Protected unchanged: "Parallel Compression Return" (track-parallel)');
    });

    it.each([
        ['omission', mf01ProviderPlan.slice(0, 3)],
        [
            'enlargement',
            [
                ...mf01ProviderPlan,
                { name: 'setTrackOutput', arguments: { trackId: 'track-parallel', outputId: 'bus-drums' } },
            ],
        ],
        ['duplicate', [...mf01ProviderPlan.slice(0, 3), mf01ProviderPlan[0]]],
    ])('rejects MF-01 provider %s without project, runtime, receipt, or history residue', async (_label, plan) => {
        setMf01Project();
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                withWorkflowCapabilitySelection('drum-routing', asCommandBatchProposal(plan))
            )
        );
        const before = structuredClone(trackStore.value?.tracks);

        await sendChatMessage(MF01_PROMPT);

        expect(chatStore.value?.messages.every((message) => !message.pendingActionConfirmationId)).toBe(true);
        expect(trackStore.value?.tracks).toEqual(before);
        expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
    });

    it.each(['missing-bus', 'duplicate-bus', 'ambiguous-role', 'frozen-target', 'locked-target'] as const)(
        'rejects an MF-01 %s scope before confirmation or mutation',
        async (scenario) => {
            setMf01Project({
                ...(scenario === 'ambiguous-role'
                    ? { 'track-room': (track) => ({ ...track, name: 'Drum Bass Room' }) }
                    : {}),
                ...(scenario === 'frozen-target' ? { 'track-snare': (track) => ({ ...track, frozen: true }) } : {}),
                ...(scenario === 'locked-target'
                    ? {
                          'track-hats': (track) => ({
                              ...track,
                              clips: [
                                  {
                                      id: 'clip-hats',
                                      trackId: track.id,
                                      name: 'Hats clip',
                                      startBeat: 0,
                                      endBeat: 4,
                                      type: 'audio',
                                      fadeInBeats: 0,
                                      fadeOutBeats: 0,
                                      gain: 1,
                                      color: '#ffffff',
                                      locked: true,
                                      muted: false,
                                  },
                              ],
                          }),
                      }
                    : {}),
            });
            if (scenario === 'missing-bus') {
                trackStore.set({
                    ...trackStore.value!,
                    tracks: trackStore.value!.tracks.filter((track) => track.id !== 'bus-drums'),
                });
            }
            if (scenario === 'duplicate-bus') {
                trackStore.set({
                    ...trackStore.value!,
                    tracks: [...trackStore.value!.tracks, createTrack('bus-drums-2', 'Drum Bus', 'bus')],
                });
            }
            runtimeMocks.generateWebLlmCompletion.mockImplementation(
                createTurnTrackedWebLlmResponder(() =>
                    withWorkflowCapabilitySelection('drum-routing', asCommandBatchProposal(mf01ProviderPlan))
                )
            );
            const before = structuredClone(trackStore.value?.tracks);

            await sendChatMessage(MF01_PROMPT);

            expect(chatStore.value?.messages.every((message) => !message.pendingActionConfirmationId)).toBe(true);
            expect(trackStore.value?.tracks).toEqual(before);
            expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toEqual([]);
        }
    );

    it('rejects MF-01 post-proposal enlargement against the immutable protected return snapshot', async () => {
        setMf01Project();
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                withWorkflowCapabilitySelection(
                    'drum-routing',
                    asCommandBatchProposal(mf01ProviderPlan, ['track-parallel'])
                )
            )
        );
        await sendChatMessage(MF01_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected MF-01 confirmation');
        }
        const replacement = confirmation.actions.map((action, index) =>
            index === 0 && action.type === 'setTrackOutput'
                ? { ...action, payload: { ...action.payload, trackId: 'track-parallel' } }
                : action
        );
        replacePendingActionConfirmationForTest({ ...confirmation, actions: replacement });

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result).toEqual({
            status: 'failed',
            reason: 'The executable action batch targets protected IDs: track-parallel.',
        });
        expect(
            ['track-kick', 'track-snare', 'track-hats', 'track-room', 'track-parallel'].map(
                (id) => getTrack(id).outputId
            )
        ).toEqual(['master', 'master', 'master', 'master', 'master']);
        expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
        expect(getPendingActionConfirmation(confirmation.id)?.executedActions).toEqual([]);
        expect(undoStore.value?.past).toEqual([]);
    });

    it('aborts the whole MF-01 group before runtime when a later route guard conflicts', async () => {
        setMf01Project();
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                withWorkflowCapabilitySelection(
                    'drum-routing',
                    asCommandBatchProposal(mf01ProviderPlan, ['track-parallel'])
                )
            )
        );
        await sendChatMessage(MF01_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected MF-01 confirmation');
        }
        const conflictingActions = confirmation.actions.map((action) =>
            action.type === 'setTrackOutput' && action.payload.trackId === 'track-room'
                ? { ...action, payload: { ...action.payload, expectedOutputId: 'other-output' } }
                : action
        );
        clearPendingActionConfirmations();
        proposePendingActionConfirmation({
            id: confirmation.id,
            prompt: confirmation.prompt,
            assistantMessageId: confirmation.assistantMessageId,
            actions: conflictingActions,
            actionLabels: confirmation.actionLabels,
            affectedIds: confirmation.affectedIds,
            protectedUnchanged: confirmation.protectedUnchanged,
            risk: confirmation.risk ?? undefined,
            executionMode: confirmation.executionMode,
            projectRevision: confirmation.projectRevision,
        });

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result.status).toBe('failed');
        expect(['track-kick', 'track-snare', 'track-hats', 'track-room'].map((id) => getTrack(id).outputId)).toEqual([
            'master',
            'master',
            'master',
            'master',
        ]);
        expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
        expect(getPendingActionConfirmation(confirmation.id)?.executedActions).toEqual([]);
        expect(undoStore.value?.past).toEqual([]);
    });

    it('reconciles a transient MF-01 runtime failure to the committed whole-group route', async () => {
        setMf01Project();
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                withWorkflowCapabilitySelection(
                    'drum-routing',
                    asCommandBatchProposal(mf01ProviderPlan, ['track-parallel'])
                )
            )
        );
        ensureRealTrackStrips(['track-kick', 'track-snare', 'track-hats', 'track-room', 'bus-drums']);
        // Proves the routing reached the engine, and that a transient failure on
        // that same real seam is what `finalizeRuntimeEffect`'s `afterAmbiguousCommit`
        // retry (see `setTrackOutput.ts`) actually recovers from: the mocked
        // `engineSetTrackOutput` is never reachable here (`resolveToasterPadBinding`
        // is always `null`), so the injected failure targets `applyRuntimeGraphDelta`
        // — the real, ordinary-routing seam — and falls through to the real
        // implementation on every other call, including the retry.
        const originalApplyRuntimeGraphDelta = audioEngineUseCases.applyRuntimeGraphDelta;
        let snareFailureInjected = false;
        engineDeltaSpy = vi.spyOn(audioEngineUseCases, 'applyRuntimeGraphDelta').mockImplementation((delta) => {
            const edge = isRecord(delta) && Array.isArray(delta.edges) ? delta.edges[0] : undefined;
            if (!snareFailureInjected && isRecord(edge) && edge.sourceId === 'track-snare') {
                snareFailureInjected = true;
                throw new Error('injected Snare route runtime failure');
            }
            return originalApplyRuntimeGraphDelta(delta);
        });
        await sendChatMessage(MF01_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );

        const result = await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });

        expect(result).toEqual({ status: 'executed' });
        expect(['track-kick', 'track-snare', 'track-hats', 'track-room'].map((id) => getTrack(id).outputId)).toEqual([
            'bus-drums',
            'bus-drums',
            'bus-drums',
            'bus-drums',
        ]);
        const snareEngineCalls = getSetTrackOutputEngineCalls(engineDeltaSpy).filter(
            (call) => call.sourceId === 'track-snare' && call.targetId === 'bus-drums'
        );
        expect(snareEngineCalls).toHaveLength(2);
        expect(isRecord(snareEngineCalls[1]?.result) && snareEngineCalls[1].result.acceptance).toBe('accepted');
        expect(getPendingActionConfirmation(confirmation?.id ?? '')?.executedActions).toHaveLength(4);
        expect(undoStore.value?.past).toHaveLength(4);
        const terminalMessage = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(terminalMessage?.content).toContain('Outcome: committed');
    });

    it('preserves a collaborator route and keeps the whole MF-01 group retryable on undo conflict', async () => {
        setMf01Project();
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                withWorkflowCapabilitySelection(
                    'drum-routing',
                    asCommandBatchProposal(mf01ProviderPlan, ['track-parallel'])
                )
            )
        );
        await sendChatMessage(MF01_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });
        trackStore.set({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) =>
                track.id === 'track-snare' ? { ...track, outputId: 'collaborator-bus' } : track
            ),
        });
        runtimeMocks.setTrackOutput.mockClear();

        await undo();

        expect(getTrack('track-snare').outputId).toBe('collaborator-bus');
        expect(['track-kick', 'track-hats', 'track-room'].map((id) => getTrack(id).outputId)).toEqual([
            'bus-drums',
            'bus-drums',
            'bus-drums',
        ]);
        expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(4);
        expect(undoStore.value?.future).toEqual([]);
    });

    it('rejects provider enlargement that would route the protected Parallel Compression track', async () => {
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                asCommandBatchProposal(
                    [
                        ...providerPlan.map((call) => ({ name: call.name, arguments: { ...call.arguments } })),
                        {
                            name: 'setTrackOutput',
                            arguments: { trackId: 'track-parallel', outputId: '$drum-bus' },
                        },
                    ],
                    ['track-parallel']
                )
            )
        );
        const before = structuredClone(trackStore.value?.tracks);

        await sendChatMessage(PROMPT);

        expect(chatStore.value?.messages.every((message) => !message.pendingActionConfirmationId)).toBe(true);
        expect(trackStore.value?.tracks).toEqual(before);
        expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
    });

    it('rejects a post-proposal batch replacement that targets the protected track', async () => {
        await sendChatMessage(PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const busAction = confirmation?.actions[0];
        if (!confirmation || busAction?.type !== 'createBus' || !busAction.payload.busId) {
            throw new Error('Expected the proposed Drum Bus batch');
        }
        const revision = captureProjectRevision();
        const replacedActions = confirmation.actions.map((action) => {
            if (action.type !== 'setTrackOutput' || action.payload.trackId !== 'track-kick') {
                return action;
            }
            return { ...action, payload: { ...action.payload, trackId: 'track-parallel' } };
        });
        replacePendingActionConfirmationForTest({ ...confirmation, actions: replacedActions });
        expect(captureProjectRevision()).toBe(revision);

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result).toEqual({
            status: 'failed',
            reason: 'The executable action batch targets protected IDs: track-parallel.',
        });
        expect(trackStore.value?.tracks.some((track) => track.id === busAction.payload.busId)).toBe(false);
        expect(
            ['track-kick', 'track-snare', 'track-hats', 'track-parallel'].map((id) => getTrack(id).outputId)
        ).toEqual(['master', 'master', 'master', 'master']);
        expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
        expect(getPendingActionConfirmation(confirmation.id)?.executedActions).toEqual([]);
        expect(undoStore.value?.past).toEqual([]);
        const terminalMessage = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation.id
        );
        expect(terminalMessage?.content).not.toContain('Affected IDs:');
        expect(terminalMessage?.content).not.toContain('Protected unchanged:');
    });

    it('aborts the whole batch before runtime, receipt, or undo publication when a later route conflicts', async () => {
        await sendChatMessage(PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const busAction = confirmation?.actions[0];
        if (!confirmation || busAction?.type !== 'createBus' || !busAction.payload.busId) {
            throw new Error('Expected the proposed Drum Bus batch');
        }
        const conflictingActions = confirmation.actions.map((action) => {
            if (action.type !== 'setTrackOutput' || action.payload.trackId !== 'track-hats') {
                return action;
            }
            return { ...action, payload: { ...action.payload, expectedOutputId: 'other-output' } };
        });
        clearPendingActionConfirmations();
        proposePendingActionConfirmation({
            id: confirmation.id,
            prompt: confirmation.prompt,
            assistantMessageId: confirmation.assistantMessageId,
            actions: conflictingActions,
            actionLabels: confirmation.actionLabels,
            affectedIds: confirmation.affectedIds,
            protectedUnchanged: confirmation.protectedUnchanged,
            risk: confirmation.risk ?? undefined,
            executionMode: confirmation.executionMode,
            projectRevision: confirmation.projectRevision,
        });

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result.status).toBe('failed');
        expect(trackStore.value?.tracks.some((track) => track.id === busAction.payload.busId)).toBe(false);
        expect(['track-kick', 'track-snare', 'track-hats'].map((id) => getTrack(id).outputId)).toEqual([
            'master',
            'master',
            'master',
        ]);
        expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
        expect(getPendingActionConfirmation(confirmation.id)?.executedActions).toEqual([]);
        expect(undoStore.value?.past).toEqual([]);
    });

    it('grounds the exact complete per-device MF-06 sidechain plan before confirmation', async () => {
        setMf06Project();
        useMf06WebLlmFixture();

        await sendChatMessage(MF06_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation?.actions).toEqual([
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-synth',
                    targetDeviceId: 'device-bass-comp-a',
                },
            },
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-synth',
                    targetDeviceId: 'device-bass-comp-b',
                },
            },
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-di',
                    targetDeviceId: 'device-bass-di-comp',
                },
            },
        ]);
        expect(confirmation?.affectedIds).not.toContain('device-guitar-comp');
        expect(confirmation?.affectedIds).not.toContain('device-bass-eq');
        expect(confirmation?.affectedIds).toEqual([
            'track-bass-synth',
            'track-kick',
            'device-bass-comp-a',
            'device-bass-comp-b',
            'track-bass-di',
            'device-bass-di-comp',
        ]);
        expect(confirmation?.protectedUnchanged).toEqual([
            { id: 'device-bass-eq', name: 'Bass Synth Bass EQ' },
            { id: 'track-guitar', name: 'Guitar' },
        ]);
        const proposal = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(proposal?.content).toContain(
            '"Kick" (track-kick) → "Bass Synth" (track-bass-synth) device "Bass Compressor A" (device-bass-comp-a, builtin-sidechain-compressor)'
        );
        expect(proposal?.content).toContain('Risk: authority-sensitive');

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });
        expect(sidechainStore.value?.routes).toEqual([
            expect.objectContaining({
                sourceTrackId: 'track-kick',
                targetTrackId: 'track-bass-synth',
                targetDeviceId: 'device-bass-comp-a',
                targetParameterId: 'threshold',
                gain: 1,
            }),
            expect.objectContaining({
                sourceTrackId: 'track-kick',
                targetTrackId: 'track-bass-synth',
                targetDeviceId: 'device-bass-comp-b',
                targetParameterId: 'threshold',
                gain: 1,
            }),
            expect.objectContaining({
                sourceTrackId: 'track-kick',
                targetTrackId: 'track-bass-di',
                targetDeviceId: 'device-bass-di-comp',
                targetParameterId: 'threshold',
                gain: 1,
            }),
        ]);
        const routeIds = sidechainStore.value?.routes.map((route) => route.id) ?? [];
        expect(routeIds).toHaveLength(3);
        expect(runtimeMocks.wireSidechainRoute.mock.calls).toEqual([
            ['track-kick', 'track-bass-synth', 'device-bass-comp-a'],
            ['track-kick', 'track-bass-synth', 'device-bass-comp-b'],
            ['track-kick', 'track-bass-di', 'device-bass-di-comp'],
        ]);
        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain('Outcome: committed');
        expect(receipt?.content).toContain('Affected IDs: track-bass-synth, track-kick, device-bass-comp-a');
        const executedActions = getPendingActionConfirmation(confirmation?.id ?? '')?.executedActions;
        for (const [index, routeId] of routeIds.entries()) {
            expect(executedActions?.[index]?.affectedIds).toContain(routeId);
            expect(receipt?.content).toContain(routeId);
        }
        expect(undoStore.value?.past).toHaveLength(3);

        await undo();
        expect(sidechainStore.value?.routes).toEqual([]);
        expect(undoStore.value?.future).toHaveLength(3);

        await redo();
        expect(sidechainStore.value?.routes).toHaveLength(3);
        expect(undoStore.value?.past).toHaveLength(3);
    });

    it('invalidates a post-admission sidechain target-device identity drift through the fingerprint guard', async () => {
        setMf06Project();
        useMf06WebLlmFixture();
        settleFixtureProjectWrites();
        // Admission explicitly drains pending project writes before its revision
        // check, even when animation frames are held. Inject the collaborator's
        // projection-only rename after real admission returns ready, then hold
        // its deferred frame through the fingerprint check. The document stays
        // unchanged, so the detail below proves the fingerprint guard detected
        // the stale target. onTestFinished restores the frame functions.
        holdAnimationFramesUntilTestFinishes();
        const projectBeforePlanning = structuredClone(getCrdtDoc<Record<string, unknown>>('root'));
        const tracksBeforePlanning = structuredClone(trackStore.value);
        const routesBeforePlanning = structuredClone(sidechainStore.value);
        const undoBeforePlanning = structuredClone(undoStore.value);
        const runtimeCallsBeforePlanning = runtimeMocks.wireSidechainRoute.mock.calls.length;

        await sendChatMessage(MF06_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const approvedRevision = captureProjectRevision();
        expect(confirmation?.approvalSnapshot.agentApproval?.targetFingerprints['device-bass-comp-a']).toBeDefined();
        expect(getCrdtDoc<Record<string, unknown>>('root')).toEqual(projectBeforePlanning);
        expect(trackStore.value).toEqual(tracksBeforePlanning);
        expect(sidechainStore.value).toEqual(routesBeforePlanning);
        expect(undoStore.value).toEqual(undoBeforePlanning);
        expect(runtimeMocks.wireSidechainRoute.mock.calls).toHaveLength(runtimeCallsBeforePlanning);

        let collaboratorState = structuredClone(trackStore.value);
        let injectedAfterAdmission = false;
        const resolveAdmission = confirmationAdmission.resolveConfirmationAdmission;
        const admissionSpy = vi
            .spyOn(confirmationAdmission, 'resolveConfirmationAdmission')
            .mockImplementation(async (input) => {
                const admission = await resolveAdmission(input);
                if (input.confirmationId !== confirmation?.id || admission.status !== 'ready') {
                    return admission;
                }
                renameMf06FirstBassCompressorInTrackStore();
                collaboratorState = structuredClone(trackStore.value);
                injectedAfterAdmission = true;
                expect(captureProjectRevision()).toBe(approvedRevision);
                expect(getCrdtDoc<Record<string, unknown>>('root')).toEqual(projectBeforePlanning);
                return admission;
            });
        onTestFinished(() => admissionSpy.mockRestore());
        expect(captureProjectRevision()).toBe(approvedRevision);

        const result = await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });

        expect(injectedAfterAdmission).toBe(true);
        expect(result).toMatchObject({
            status: 'invalidated',
            detail: 'The approved target fingerprints no longer match.',
        });
        expect(getCrdtDoc<Record<string, unknown>>('root')).toEqual(projectBeforePlanning);
        expect(trackStore.value).toEqual(collaboratorState);
        expect(sidechainStore.value).toEqual(routesBeforePlanning);
        expect(runtimeMocks.wireSidechainRoute.mock.calls).toHaveLength(runtimeCallsBeforePlanning);
        expect(undoStore.value).toEqual(undoBeforePlanning);
        expect(getPendingActionConfirmation(confirmation?.id ?? '')).toMatchObject({
            status: 'invalidated',
            executedActions: [],
        });
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation?.id)
                ?.content
        ).toBe(
            'This proposal was not executed because the project changed after it was created. Review the current project and submit the command again.'
        );
    });

    it('invalidates a queued real device identity edit at the settled revision gate', async () => {
        setMf06Project();
        useMf06WebLlmFixture();
        settleFixtureProjectWrites();
        holdAnimationFramesUntilTestFinishes();
        await sendChatMessage(MF06_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const approvedRevision = captureProjectRevision();
        const rootBeforeEdit = structuredClone(getCrdtDoc<Record<string, unknown>>('root'));
        const routesBeforeEdit = structuredClone(sidechainStore.value);
        const undoBeforeEdit = structuredClone(undoStore.value);
        const runtimeCallsBeforeEdit = runtimeMocks.wireSidechainRoute.mock.calls.length;
        const pendingBeforeEdit = countPendingAutomergeStorageWrites();

        renameMf06FirstBassCompressorInTrackStore();
        const collaboratorState = structuredClone(trackStore.value);
        expect(countPendingAutomergeStorageWrites()).toBe(pendingBeforeEdit + 1);
        expect(captureProjectRevision()).toBe(approvedRevision);
        expect(getCrdtDoc<Record<string, unknown>>('root')).toEqual(rootBeforeEdit);

        const result = await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });

        expect(result).toEqual({
            status: 'invalidated',
            reason: AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON,
            divergence: expect.objectContaining({ kind: 'ambiguous-same-object', mayReapply: false }),
        });
        expect(captureProjectRevision()).not.toBe(approvedRevision);
        expect(JSON.stringify(getCrdtDoc('root'))).toContain('device-bass-comp-a-collaborator');
        expect(trackStore.value).toEqual(collaboratorState);
        expect(sidechainStore.value).toEqual(routesBeforeEdit);
        expect(runtimeMocks.wireSidechainRoute.mock.calls).toHaveLength(runtimeCallsBeforeEdit);
        expect(undoStore.value).toEqual(undoBeforeEdit);
        expect(getPendingActionConfirmation(confirmation?.id ?? '')).toMatchObject({
            status: 'invalidated',
            executedActions: [],
        });
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation?.id)
                ?.content
        ).toContain(AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON);
    });

    it.each(['webllm', 'cloud'] as const)(
        'keeps the original unmeasured masking proposal visible with Confirm blocked on %s',
        async (backend) => {
            setMf06Project();
            settleFixtureProjectWrites();
            const before = {
                tracks: structuredClone(trackStore.value),
                routes: structuredClone(sidechainStore.value),
                undo: structuredClone(undoStore.value),
                revision: captureProjectRevision(),
            };
            if (backend === 'cloud') {
                runtimeMocks.backend.value = 'cloud';
                useMf06HostedFixture({ intake: maskingMetricIntake });
            } else {
                useMf06WebLlmFixture(() => undefined, maskingMetricIntake);
            }

            const planning = vi.spyOn(inference, 'generateToolPlanningOutcome');
            onTestFinished(() => {
                planning.mockRestore();
            });
            await sendChatMessage(EX06_PROMPT);

            const [intakeTurn, nextTurn] = planning.mock.calls;
            expect(intakeTurn?.[11]).toHaveProperty('keptCapabilityIds', expect.any(Array));
            expect(intakeTurn?.[11]).not.toHaveProperty('admittedCapabilityId');
            expect(nextTurn?.[11]).toHaveProperty('admittedCapabilityId', 'sidechain-routing');
            const confirmationId =
                chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                    ?.pendingActionConfirmationId ?? '';
            const confirmation = getPendingActionConfirmation(confirmationId);
            if (!confirmation) {
                throw new TypeError('Expected the complete original masking proposal to remain visible.');
            }
            const metricState = confirmation.approvalSnapshot.metricGoalState;
            expect(metricGoalStateCodec(metricState)?.authorities).toMatchObject([
                { origin: 'admitted-workflow', kind: 'perceptual', goals: [{ relation: 'unsupported' }] },
            ]);
            expect(confirmation.approvalSnapshot.agentApproval?.metricGoalState).toBe(metricState);
            expect(agentRunLifecycle.get(confirmation.runId ?? '')?.plan?.metricGoalState).toBe(metricState);
            expect(agentRunLifecycle.get(confirmation.runId ?? '')?.plan?.applicationToolReceipts).toContainEqual(
                expect.objectContaining({
                    toolName: 'analysis.measure',
                    status: 'failure',
                    error: expect.objectContaining({ code: 'unknown-section' }),
                })
            );
            expect(confirmation?.actions.map((action) => action.type)).toEqual([
                'addSidechainRoute',
                'addSidechainRoute',
                'addSidechainRoute',
            ]);
            expect(getAgentApprovalView({ confirmationId })).toMatchObject({
                canConfirm: false,
                metricGoals: { status: 'blocked' },
            });
            await expect(confirmPendingChatActions({ confirmationId })).resolves.toMatchObject({
                status: 'failed',
                reason: expect.stringMatching(/metric|objective|measur/u),
            });
            expect(trackStore.value).toEqual(before.tracks);
            expect(sidechainStore.value).toEqual(before.routes);
            expect(undoStore.value).toEqual(before.undo);
            expect(captureProjectRevision()).toBe(before.revision);
            expect(runtimeMocks.wireSidechainRoute).not.toHaveBeenCalled();
        }
    );

    it('executes, receipts, undoes, and redoes a separate literal sidechain-routing control without replacing either sound', async () => {
        setMf06Project();
        const originalTracks = structuredClone(trackStore.value?.tracks);
        useMf06WebLlmFixture();

        await sendChatMessage(EX06_ROUTING_CONTROL_PROMPT);

        const providerRequest = vi.mocked(generateWebLlmCompletion).mock.calls[0]?.[1];
        expect(providerRequest).toContain(EX06_ROUTING_CONTROL_PROMPT);
        if (typeof providerRequest !== 'string') {
            throw new TypeError('Expected one EX-06 provider request message');
        }
        expect(isRecord(getProviderContext(providerRequest).sidechainRoutingCapability)).toBe(true);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'addSidechainRoute'
                    ? [[action.payload.sourceTrackId, action.payload.targetTrackId, action.payload.targetDeviceId]]
                    : []
            )
        ).toEqual([
            ['track-kick', 'track-bass-synth', 'device-bass-comp-a'],
            ['track-kick', 'track-bass-synth', 'device-bass-comp-b'],
            ['track-kick', 'track-bass-di', 'device-bass-di-comp'],
        ]);
        expect(confirmation).toMatchObject({
            risk: { level: 'authority-sensitive' },
            protectedUnchanged: [
                { id: 'device-bass-eq', name: 'Bass Synth Bass EQ' },
                { id: 'track-guitar', name: 'Guitar' },
            ],
        });
        expect(trackStore.value?.tracks).toEqual(originalTracks);

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });

        expect(trackStore.value?.tracks).toEqual(originalTracks);
        expect(sidechainStore.value?.routes).toEqual([
            expect.objectContaining({
                sourceTrackId: 'track-kick',
                targetTrackId: 'track-bass-synth',
                targetDeviceId: 'device-bass-comp-a',
                targetParameterId: 'threshold',
                gain: 1,
            }),
            expect.objectContaining({
                sourceTrackId: 'track-kick',
                targetTrackId: 'track-bass-synth',
                targetDeviceId: 'device-bass-comp-b',
                targetParameterId: 'threshold',
                gain: 1,
            }),
            expect.objectContaining({
                sourceTrackId: 'track-kick',
                targetTrackId: 'track-bass-di',
                targetDeviceId: 'device-bass-di-comp',
                targetParameterId: 'threshold',
                gain: 1,
            }),
        ]);
        expect(runtimeMocks.wireSidechainRoute.mock.calls).toEqual([
            ['track-kick', 'track-bass-synth', 'device-bass-comp-a'],
            ['track-kick', 'track-bass-synth', 'device-bass-comp-b'],
            ['track-kick', 'track-bass-di', 'device-bass-di-comp'],
        ]);
        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain('Outcome: committed');
        expect(receipt?.content).toContain('Affected IDs: track-bass-synth, track-kick, device-bass-comp-a');
        const routeIds = sidechainStore.value?.routes.map((route) => route.id) ?? [];
        const executedActions = getPendingActionConfirmation(confirmation?.id ?? '')?.executedActions;
        expect(routeIds).toHaveLength(3);
        for (const [index, routeId] of routeIds.entries()) {
            expect(executedActions?.[index]?.affectedIds).toContain(routeId);
            expect(receipt?.content).toContain(routeId);
        }

        await undo();
        expect(sidechainStore.value?.routes).toEqual([]);
        expect(trackStore.value?.tracks).toEqual(originalTracks);
        expect(undoStore.value?.future).toHaveLength(3);

        await redo();
        expect(sidechainStore.value?.routes).toHaveLength(3);
        expect(trackStore.value?.tracks).toEqual(originalTracks);
        expect(undoStore.value?.past).toHaveLength(3);
    });

    it('normalizes the separate literal sidechain control to the WebLLM action order', async () => {
        setMf06Project();
        runtimeMocks.backend.value = 'cloud';
        useMf06HostedFixture({ reverse: true });

        await sendChatMessage(EX06_ROUTING_CONTROL_PROMPT);

        const userMessage = getHostedUserMessage(getHostedRequestBody());
        expect(userMessage).toContain(EX06_ROUTING_CONTROL_PROMPT);
        expect(isRecord(getProviderContext(userMessage).sidechainRoutingCapability)).toBe(true);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation?.actions).toEqual([
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-synth',
                    targetDeviceId: 'device-bass-comp-a',
                },
            },
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-synth',
                    targetDeviceId: 'device-bass-comp-b',
                },
            },
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-di',
                    targetDeviceId: 'device-bass-di-comp',
                },
            },
        ]);
    });

    it.each(['omission', 'enlargement'] as const)(
        'rejects EX-06 provider %s without replacing sounds or leaving state residue',
        async (scenario) => {
            setMf06Project();
            const originalTracks = structuredClone(trackStore.value?.tracks);
            useMf06WebLlmFixture((plan) => {
                if (scenario === 'omission') {
                    plan.pop();
                    return;
                }
                plan.push({
                    name: 'addSidechainRoute',
                    arguments: {
                        sourceTrackId: 'track-kick',
                        targetTrackId: 'track-guitar',
                        targetDeviceId: 'device-guitar-comp',
                    },
                });
            });

            await sendChatMessage(EX06_ROUTING_CONTROL_PROMPT);

            expect(chatStore.value?.messages.every((message) => !message.pendingActionConfirmationId)).toBe(true);
            expect(trackStore.value?.tracks).toEqual(originalTracks);
            expect(sidechainStore.value?.routes).toEqual([]);
            expect(runtimeMocks.wireSidechainRoute).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toEqual([]);
        }
    );

    /**
     * `commandProjectDivergencePort` is wired to `inspectAgentProjectDivergence`,
     * and `beforeEach` wires `agentProjectInspectionPort` to `failProjectInspection`.
     * Any settled post-proposal change (including this collaborator route) therefore
     * returns `ambiguous-same-object` (`AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON`)
     * without revalidating individual commands or naming only changed targets.
     */
    it('refuses EX-06 routing atomically when the project changes after the proposal, leaving no receipt or runtime prefix', async () => {
        setMf06Project();
        const originalTracks = structuredClone(trackStore.value?.tracks);
        useMf06WebLlmFixture();
        await sendChatMessage(EX06_ROUTING_CONTROL_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const collaboratorRoute = {
            id: 'route-collaborator',
            sourceTrackId: 'track-kick',
            targetTrackId: 'track-bass-synth',
            targetDeviceId: 'device-bass-comp-b',
            targetParameterId: 'threshold',
            gain: 0.5,
        };
        sidechainStore.set({ routes: [collaboratorRoute] });
        settleFixtureProjectWrites();

        const result = await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });

        expect(result).toEqual({
            status: 'invalidated',
            reason: AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON,
            divergence: expect.objectContaining({ kind: 'ambiguous-same-object', mayReapply: false }),
        });
        expect(trackStore.value?.tracks).toEqual(originalTracks);
        expect(sidechainStore.value?.routes).toEqual([collaboratorRoute]);
        expect(runtimeMocks.wireSidechainRoute).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
        expect(getPendingActionConfirmation(confirmation?.id ?? '')?.executedActions).toEqual([]);
        const terminalMessage = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(terminalMessage?.content).toContain(AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON);
    });

    /**
     * #2883 decision: `handleAddSidechainRoute`'s `canReapplyAfterDivergence`
     * (`hasCompleteSnapshot`) preserves conservative refusal for incomplete or
     * invalid snapshots (`handleAddSidechainRoute.spec.ts` covers blank `routeId`,
     * empty `targetDeviceId`, and non-finite `gain`). Contrary to the earlier
     * #2883 premise, `routeId` is NOT absent from the compiled proposal
     * envelope: `migrateLegacyAppActionToVersionedCommandEnvelope` runs
     * `materializeCommandHandlerArguments` -> `resolveRoute`, so
     * `commandBatch.serialized` carries a materialized `routeId`,
     * `targetDeviceId`, `targetParameterId`, and `gain` even though raw
     * `confirmation.actions` still omits `routeId`. With
     * `captureAgentProjectInspectionState` configured, renaming
     * `track-bass-synth` therefore classifies as `compatible-same-object`
     * (`mayReapply: true`) and requests reapproval instead of failing closed.
     */
    it('requests reapproval as compatible-same-object for MF-06 when project inspection is configured because proposal compilation materializes routeId', async () => {
        setMf06Project();
        agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
        useMf06WebLlmFixture();
        await sendChatMessage(MF06_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected MF-06 confirmation');
        }
        const sidechainActions = confirmation.actions.filter((action) => action.type === 'addSidechainRoute');
        expect(sidechainActions.length).toBeGreaterThan(0);
        expect(sidechainActions.every((action) => action.payload.routeId === undefined)).toBe(true);
        const commandBatch = confirmation.approvalSnapshot.commandBatch;
        if (!commandBatch) {
            throw new Error('Expected compiled MF-06 command batch');
        }
        const parsedBatch = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
        if (parsedBatch.status !== 'valid') {
            throw new Error(`Expected valid MF-06 command batch envelope: ${parsedBatch.reason}`);
        }
        const compiledSidechainCommands = parsedBatch.envelope.commands.filter(
            (command) => command.operation === 'addSidechainRoute'
        );
        expect(compiledSidechainCommands).toHaveLength(sidechainActions.length);
        expect(
            compiledSidechainCommands.every(
                (command) =>
                    typeof command.arguments.routeId === 'string' && command.arguments.routeId.startsWith('sidechain-')
            )
        ).toBe(true);
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === 'track-bass-synth' ? { ...track, name: 'Bass Synth Renamed' } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        flushFixtureStorageOwner('tracks');
        const collaboratorTracks = structuredClone(trackStore.value?.tracks ?? []);

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result).toEqual({
            status: 'reapproval_required',
            divergence: {
                kind: 'compatible-same-object',
                mayReapply: true,
                repairCandidates: [],
                targetIds: ['track-bass-synth'],
            },
        });
        expect(trackStore.value?.tracks).toEqual(collaboratorTracks);
        expect(sidechainStore.value?.routes).toEqual([]);
        expect(runtimeMocks.wireSidechainRoute).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
    });

    it('normalizes a reversed hosted MF-06 plan to the app-owned WebLLM action order', async () => {
        setMf06Project();
        runtimeMocks.backend.value = 'cloud';
        useMf06HostedFixture({ reverse: true });

        await sendChatMessage(MF06_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            isRecord(getProviderContext(getHostedUserMessage(getHostedRequestBody())).sidechainRoutingCapability)
        ).toBe(true);
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'addSidechainRoute' ? [action.payload.targetDeviceId] : []
            )
        ).toEqual(['device-bass-comp-a', 'device-bass-comp-b', 'device-bass-di-comp']);
    });

    it.each(['omission', 'duplicate', 'enlargement'] as const)(
        'rejects MF-06 provider %s without project, runtime, receipt, or history residue',
        async (scenario) => {
            setMf06Project();
            useMf06WebLlmFixture((plan) => {
                if (scenario === 'omission') {
                    plan.pop();
                } else if (scenario === 'duplicate') {
                    plan[2] = plan[0]!;
                } else {
                    plan.push({
                        name: 'addSidechainRoute',
                        arguments: {
                            sourceTrackId: 'track-kick',
                            targetTrackId: 'track-guitar',
                            targetDeviceId: 'device-guitar-comp',
                        },
                    });
                }
            });

            await sendChatMessage(MF06_PROMPT);

            expect(chatStore.value?.messages.every((message) => !message.pendingActionConfirmationId)).toBe(true);
            expect(sidechainStore.value?.routes).toEqual([]);
            expect(runtimeMocks.wireSidechainRoute).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toEqual([]);
        }
    );

    it.each(['ambiguous-kick', 'ambiguous-bass'] as const)(
        'fails closed for an MF-06 %s role before confirmation',
        async (scenario) => {
            setMf06Project();
            const extra =
                scenario === 'ambiguous-kick'
                    ? createTrack('track-kick-two', 'BD')
                    : createTrack('track-bass-room', 'Bass Room');
            trackStore.set({ ...trackStore.value!, tracks: [...trackStore.value!.tracks, extra] });
            runtimeMocks.generateWebLlmCompletion.mockResolvedValue('[]');

            await sendChatMessage(MF06_PROMPT);

            expect(chatStore.value?.messages.every((message) => !message.pendingActionConfirmationId)).toBe(true);
            expect(sidechainStore.value?.routes).toEqual([]);
        }
    );

    it('excludes frozen and locked bass tracks and exposes them as protected', async () => {
        setMf06Project();
        const bassDi = getTrack('track-bass-di');
        const bassSynth = getTrack('track-bass-synth');
        const bassGuitar = createTrack('track-bass-guitar', 'Bass Guitar');
        bassGuitar.devices = [
            {
                id: 'device-bass-guitar-comp',
                name: 'Bass Guitar Compressor',
                type: 'builtin-sidechain-compressor',
                bypassed: false,
                parameterValues: {},
            },
        ];
        trackStore.set({
            ...trackStore.value!,
            tracks: [
                ...trackStore.value!.tracks.map((track) => {
                    if (track.id === bassDi.id) {
                        return { ...track, frozen: true };
                    }
                    if (track.id === bassSynth.id) {
                        return {
                            ...track,
                            clips: [
                                {
                                    id: 'clip-bass',
                                    trackId: track.id,
                                    name: 'Bass clip',
                                    startBeat: 0,
                                    endBeat: 4,
                                    type: 'audio' as const,
                                    fadeInBeats: 0,
                                    fadeOutBeats: 0,
                                    gain: 1,
                                    color: '#ffffff',
                                    locked: true,
                                    muted: false,
                                },
                            ],
                        };
                    }
                    return track;
                }),
                bassGuitar,
            ],
        });
        useMf06WebLlmFixture();

        await sendChatMessage(MF06_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation?.actions).toEqual([
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-guitar',
                    targetDeviceId: 'device-bass-guitar-comp',
                },
            },
        ]);
        expect(confirmation?.protectedUnchanged).toEqual(
            expect.arrayContaining([
                { id: 'track-bass-synth', name: 'Bass Synth' },
                { id: 'track-bass-di', name: 'Bass DI' },
            ])
        );
    });

    it('excludes an already-satisfied exact device route while planning every remaining target', async () => {
        setMf06Project();
        sidechainStore.set({
            routes: [
                {
                    id: 'route-existing',
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-synth',
                    targetDeviceId: 'device-bass-comp-a',
                    targetParameterId: 'threshold',
                    gain: 1,
                },
            ],
        });
        useMf06WebLlmFixture();

        await sendChatMessage(MF06_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'addSidechainRoute' ? [action.payload.targetDeviceId] : []
            )
        ).toEqual(['device-bass-comp-b', 'device-bass-di-comp']);
        expect(confirmation?.protectedUnchanged).toContainEqual({
            id: 'device-bass-comp-a',
            name: 'Bass Synth Bass Compressor A',
        });
    });

    /** Same fail-closed inspection-failure divergence behavior as the EX-06 case, over the MF-06 batch. */
    it('refuses the whole MF-06 batch before runtime when the project changes after the proposal', async () => {
        setMf06Project();
        useMf06WebLlmFixture();
        await sendChatMessage(MF06_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const collaboratorRoute = {
            id: 'route-collaborator',
            sourceTrackId: 'track-kick',
            targetTrackId: 'track-bass-synth',
            targetDeviceId: 'device-bass-comp-b',
            targetParameterId: 'threshold',
            gain: 0.5,
        };
        sidechainStore.set({ routes: [collaboratorRoute] });
        settleFixtureProjectWrites();

        const result = await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });

        expect(result).toEqual({
            status: 'invalidated',
            reason: AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON,
            divergence: expect.objectContaining({ kind: 'ambiguous-same-object', mayReapply: false }),
        });
        expect(sidechainStore.value?.routes).toEqual([collaboratorRoute]);
        expect(runtimeMocks.wireSidechainRoute).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
        expect(getPendingActionConfirmation(confirmation?.id ?? '')?.executedActions).toEqual([]);
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation?.id)
                ?.content
        ).toContain(AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON);
    });

    it('reconciles a transient MF-06 runtime failure from committed durable routes', async () => {
        setMf06Project();
        useMf06WebLlmFixture();
        runtimeMocks.wireSidechainRoute
            .mockImplementationOnce(() => {
                throw new Error('injected sidechain wire failure');
            })
            .mockImplementation(() => undefined);
        await sendChatMessage(MF06_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );

        const result = await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });

        expect(result).toEqual({ status: 'executed' });
        expect(sidechainStore.value?.routes).toHaveLength(3);
        expect(
            runtimeMocks.wireSidechainRoute.mock.calls.filter(
                ([sourceTrackId, _targetTrackId, targetDeviceId]) =>
                    sourceTrackId === 'track-kick' && targetDeviceId === 'device-bass-comp-a'
            )
        ).toHaveLength(2);
        expect(undoStore.value?.past).toHaveLength(3);
    });

    it('preserves collaborator-modified sidechain truth and keeps grouped undo retryable', async () => {
        setMf06Project();
        useMf06WebLlmFixture();
        await sendChatMessage(MF06_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });
        const routes = sidechainStore.value?.routes ?? [];
        const collaboratorRoutes = routes.map((route, index) => (index === 1 ? { ...route, gain: 0.5 } : route));
        sidechainStore.set({ routes: collaboratorRoutes });
        runtimeMocks.unwireSidechainRoute.mockClear();

        await undo();

        expect(sidechainStore.value?.routes).toEqual(collaboratorRoutes);
        expect(runtimeMocks.unwireSidechainRoute).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(3);
        expect(undoStore.value?.future).toEqual([]);
    });
});
