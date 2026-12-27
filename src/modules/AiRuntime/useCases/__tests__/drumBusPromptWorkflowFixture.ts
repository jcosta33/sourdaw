import { type MockInstance, onTestFinished, vi } from 'vitest';
import { captureCommandBatchPreflightState } from '#/app/captureCommandBatchPreflightState';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { markerStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, runtimeGraphTopology, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import * as audioEngineUseCases from '#/modules/AudioEngine/useCases';
import { clearAgentSectionRenderArtifacts, getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import * as collaborationPorts from '#/modules/Collaboration/ports';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    commandBatchPreflightPort,
    commandProjectDivergencePort,
    commandProjectRevisionPort,
    commandTrackDefaultsPort,
    configureCommandBatchIdempotency,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import {
    agentProjectInspectionPort,
    captureProjectRevision,
    inspectAgentProjectDivergence,
    projectRevisionMatchesLiveIgnoringSaveWrites,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { sidechainStore } from '#/modules/Routing/stores';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';
import { cloudSession } from '../../repositories/cloudLlm/cloudSession';
import { generateWebLlmCompletion } from '../../repositories/webLlm/generateWebLlmCompletion';
import { clearAiHistory } from '../../stores/aiActionHistoryStore';
import { chatStore } from '../../stores/chatStore';
import { clearPendingActionConfirmations } from '../../stores/pendingActionConfirmationStore';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { sendChatMessage as sendChatMessageUseCase } from '../sendChatMessage';
import { withWorkflowCapabilitySelection } from './workflowCapabilitySelectionFixture';

// The divergence classifier answers an ambiguous divergence when its project inspection fails.
export function failProjectInspection(): never {
    throw new Error('Project inspection is unavailable.');
}

export const PROMPT =
    'Create a Drum Bus and route Kick, Snare, and Hats into it, leaving Parallel Compression unchanged.';
export const MF01_PROMPT = 'Route every drum track except the parallel-compression return into the Drum Bus.';
export const MF01_PARAPHRASE =
    'Send the complete drum kit to the existing Drum Bus, but leave its parallel compression return routed as it is.';
export const MF06_PROMPT = 'Create a sidechain from the kick to every bass compressor that supports sidechain input.';
export const EX06_ROUTING_CONTROL_PROMPT = MF06_PROMPT;
export const EX11_PROMPT =
    'Create a Drum Bus for Kick, Snare, and Hats, create a parallel-compression bus fed post-fader from the Drum Bus at -12 dB, keep Drum Room routed directly to Master, lower the parallel-compression bus by 1.5 dB, and render Verse One and Chorus One for comparison.';

export function flushFixtureStorageOwner(key: string): void {
    const storage = fixtureStorageOwners.get(`root:${key}`);
    if (!storage) {
        throw new Error(`Expected fixture-owned ${key} storage adapter`);
    }
    storage.flushPendingUnscopedWrite();
}

export function settleFixtureProjectWrites(): void {
    for (const key of ['tracks', 'markers', 'sidechainRoutes', 'adjustmentLayers']) {
        flushFixtureStorageOwner(key);
    }
}

export function holdAnimationFramesUntilTestFinishes(): void {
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

export function sendChatMessage(prompt: string) {
    settleFixtureProjectWrites();
    return sendChatMessageUseCase(prompt);
}

export function deferNextIdempotencyLookup(): { lookupStarted: Promise<void>; releaseLookup: () => void } {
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

export const providerPlan = [
    { name: 'createBus', arguments: { name: 'Drum Bus', binding: 'drum-bus' } },
    { name: 'setTrackOutput', arguments: { trackId: 'track-kick', outputId: '$drum-bus' } },
    { name: 'setTrackOutput', arguments: { trackId: 'track-snare', outputId: '$drum-bus' } },
    { name: 'setTrackOutput', arguments: { trackId: 'track-hats', outputId: '$drum-bus' } },
] as const;

export const mf01ProviderPlan = [
    { name: 'setTrackOutput', arguments: { trackId: 'track-kick', outputId: 'bus-drums' } },
    { name: 'setTrackOutput', arguments: { trackId: 'track-snare', outputId: 'bus-drums' } },
    { name: 'setTrackOutput', arguments: { trackId: 'track-hats', outputId: 'bus-drums' } },
    { name: 'setTrackOutput', arguments: { trackId: 'track-room', outputId: 'bus-drums' } },
] as const;

export const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

export function createTrack(id: string, name: string, kind: Track['kind'] = 'audio'): Track {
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

export function createTestAudioBuffer(sampleRate = 44_100): AudioBuffer {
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

export function getTrack(id: string): Track {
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
export function ensureRealTrackStrips(trackIds: readonly string[]): void {
    for (const trackId of trackIds) {
        audioEngineUseCases.ensureTrackStrip(trackId);
    }
}

export type SetTrackOutputEngineCall = { sourceId: string; targetId: string; result: unknown };
export type RuntimeGraphDeltaSpy = MockInstance<typeof audioEngineUseCases.applyRuntimeGraphDelta>;

/**
 * Reduces an `applyRuntimeGraphDelta` spy down to the `set-track-output`
 * deltas it observed, pairing each with the result the (real) engine
 * returned, so a test can prove routing both reached the engine and was
 * accepted by it, not merely attempted.
 */
export function getSetTrackOutputEngineCalls(spy: RuntimeGraphDeltaSpy): SetTrackOutputEngineCall[] {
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

export function setMf01Project(overrides: Partial<Record<string, (track: Track) => Track>> = {}): void {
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

export function getHostedRequestBody(): string {
    const body = runtimeMocks.fetch.mock.calls[0]?.[1]?.body;
    if (typeof body !== 'string') {
        throw new TypeError('Expected one hosted provider request body');
    }
    return body;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getHostedUserMessage(requestBody: string): string {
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
export function getProviderSection(userMessage: string, section: string): Record<string, unknown> {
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
export function getProviderContext(userMessage: string): Record<string, unknown> {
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
export const SCOPE_TARGET_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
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
export type ScopeRange = { startBeat: number; endBeat: number };

export function computeGroundedPlanScope(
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
export function asCommandBatchProposal(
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
export function catalogDiscoveryPlan(
    finalCalls: readonly { name: string; arguments: Record<string, unknown> }[]
): Array<{ name: string; arguments: Record<string, unknown> }> {
    const names = getExpectedCatalogCommandNames(finalCalls);
    return [{ name: 'agent.catalog.discover', arguments: { category: 'command', names } }];
}

export function getExpectedCatalogCommandNames(
    finalCalls: readonly { name: string; arguments: Record<string, unknown> }[]
): string[] {
    const domainNames = finalCalls.flatMap((call) => {
        if (call.name === 'selectWorkflowCapability') {
            return [];
        }
        if (call.name === 'command.batch.propose') {
            const commands = call.arguments.commands;
            if (!Array.isArray(commands)) {
                return [];
            }
            return commands.flatMap((command) =>
                isRecord(command) && typeof command.name === 'string' ? [command.name] : []
            );
        }
        return [call.name];
    });
    return [...new Set(domainNames)];
}

export function getApplicationToolReceipts(userMessage: string): unknown[] {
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
export function getReplayedToolReceipts(requestBody: string): unknown[] {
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

export function assertDiscoveredCommandSchemas(
    receipts: readonly unknown[],
    finalCalls: readonly { name: string; arguments: Record<string, unknown> }[]
): void {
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
 * Command discovery, then the proposal use the production tool loop.
 *
 * `planningRounds` sizes the fixture for the bounded correction loop: one
 * correction attempt repeats discovery and proposal, so a case that exercises a
 * rejected-then-retried plan admits `planningRounds: 2` (four provider turns)
 * instead of failing the fixture on the correction round's first turn.
 */
export function createTurnTrackedWebLlmResponder(
    buildFinalCalls: (userMessage: string) => Array<{ name: string; arguments: Record<string, unknown> }>,
    { planningRounds = 1 }: { planningRounds?: number } = {}
): (systemPrompt: string, userMessage: string) => Promise<string> {
    let turn = 0;
    const turnsPerRound = 2;
    const maxTurns = planningRounds * turnsPerRound;
    return (_systemPrompt, userMessage) => {
        turn += 1;
        if (turn > maxTurns) {
            throw new Error(`Expected at most ${maxTurns} WebLLM provider turns`);
        }
        const phase = (turn - 1) % turnsPerRound;
        const finalCalls = buildFinalCalls(userMessage);
        if (phase === 0) {
            return Promise.resolve(JSON.stringify(catalogDiscoveryPlan(finalCalls)));
        }
        assertDiscoveredCommandSchemas(getApplicationToolReceipts(userMessage), finalCalls);
        return Promise.resolve(JSON.stringify(finalCalls));
    };
}

export function toolCallsResponse(calls: readonly { name: string; arguments: Record<string, unknown> }[]): Response {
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
export function createTurnTrackedHostedResponder(
    buildFinalCalls: (userMessage: string) => Array<{ name: string; arguments: Record<string, unknown> }>,
    planningRounds = 1
): (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch> {
    let turn = 0;
    const turnsPerRound = 2;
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
        const finalCalls = buildFinalCalls(userMessage);
        if (phase === 0) {
            return Promise.resolve(toolCallsResponse(catalogDiscoveryPlan(finalCalls)));
        }
        assertDiscoveredCommandSchemas(getReplayedToolReceipts(init.body), finalCalls);
        return Promise.resolve(toolCallsResponse(finalCalls));
    };
}

export function createEx11ProviderPlanFromUserMessage(userMessage: string) {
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
export function getEx11ProtectedTargetIds(userMessage: string): string[] {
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
export function getEx11ExtraTargetIds(userMessage: string): string[] {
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
export function getEx11ExtraTargetRanges(userMessage: string): ScopeRange[] {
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

export function useEx11WebLlmFixture(): void {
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

export function useEx11HostedFixture(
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

export function setEx11Project(): void {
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

export function createMf01ProviderPlanFromUserMessage(userMessage: string) {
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
export function getMf01ProtectedTargetIds(userMessage: string): string[] {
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

export function useMf01WebLlmFixture(): void {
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

export function useMf01HostedFixture({ reverse = false }: { reverse?: boolean } = {}): void {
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

export function setMf06Project(): void {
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

export function renameMf06FirstBassCompressorInTrackStore(): void {
    trackStore.set({
        ...trackStore.value!,
        tracks: trackStore.value!.tracks.map((track) => {
            if (track.id !== 'track-bass-synth') {
                return track;
            }
            return {
                ...track,
                devices: track.devices.map((device) => {
                    if (device.id !== 'device-bass-comp-a') {
                        return device;
                    }
                    return { ...device, id: 'device-bass-comp-a-collaborator' };
                }),
            };
        }),
    });
}

export function createMf06ProviderPlanFromUserMessage(userMessage: string) {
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
        return { name: 'addSidechainRoute', arguments: route };
    });
}

/**
 * The MF-06/EX-06 sidechain capability's `protectedTargets` is the application's
 * own reason those devices and tracks stay out of `scope.targetIds`; reading it
 * back keeps the fixture's declared `plan.scope` in step with whatever
 * `getSidechainRoutingPromptScope` actually protected for this project state
 * (frozen tracks, already-satisfied device routes, unsupported devices, ...).
 */
export function getMf06ProtectedTargetIds(userMessage: string): string[] {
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

export function useMf06WebLlmFixture(
    transform: (plan: ReturnType<typeof createMf06ProviderPlanFromUserMessage>) => void = () => undefined
): void {
    runtimeMocks.generateWebLlmCompletion.mockImplementation(
        createTurnTrackedWebLlmResponder((userMessage) => {
            const plan = createMf06ProviderPlanFromUserMessage(userMessage);
            transform(plan);
            return asCommandBatchProposal(plan, getMf06ProtectedTargetIds(userMessage));
        })
    );
}

export function useMf06HostedFixture({ reverse = false }: { reverse?: boolean } = {}): void {
    runtimeMocks.fetch.mockImplementation(
        createTurnTrackedHostedResponder((userMessage) => {
            const plan = createMf06ProviderPlanFromUserMessage(userMessage);
            if (reverse) {
                plan.reverse();
            }
            return asCommandBatchProposal(plan, getMf06ProtectedTargetIds(userMessage));
        })
    );
}

export type DrumBusPromptWorkflowRuntimeMocks = {
    backend: { value: 'cloud' | 'webllm' };
    addDeviceToStrip: Mock;
    clearReportedLatency: Mock;
    fetch: Mock<typeof fetch>;
    generateWebLlmCompletion: Mock<(systemPrompt: string, userMessage: string) => Promise<string>>;
    getAllSidechainRoutes: Mock<() => never[]>;
    removeDeviceFromStrip: Mock;
    removeSend: Mock;
    renderOffline: Mock;
    resolveToasterPadBinding: Mock<() => null>;
    setSend: Mock;
    setTrackGain: Mock;
    setTrackOutput: Mock;
    unwireSidechainRoute: Mock;
    wireSidechainRoute: Mock;
};

export type DrumBusPromptWorkflowStorageOwners = ReadonlyMap<string, { flushPendingUnscopedWrite(): void }>;

let runtimeMocks: DrumBusPromptWorkflowRuntimeMocks;
let fixtureStorageOwners: DrumBusPromptWorkflowStorageOwners;

export function configureDrumBusPromptWorkflowRuntime(
    configuredRuntimeMocks: DrumBusPromptWorkflowRuntimeMocks,
    configuredStorageOwners: DrumBusPromptWorkflowStorageOwners
): void {
    runtimeMocks = configuredRuntimeMocks;
    fixtureStorageOwners = configuredStorageOwners;
}

export async function setupDrumBusPromptWorkflow(): Promise<void> {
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
}

export async function teardownDrumBusPromptWorkflow(): Promise<void> {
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
}
