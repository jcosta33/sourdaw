import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import {
    getArrangementHandlers,
    getAutomationParameterRange,
    getAutomationParameterUnavailableReason,
    getMixRecipeCatalog,
    setArrangementEventBus,
} from '#/modules/Arrangement/useCases';
import { removeTrackStrip } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { getAutomationHandlers, setAutomationParameterRangeResolver } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    captureProjectIdentity,
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { createAcceptanceFixtureLifetime } from '../../__tests__/acceptanceFixtureLifetime';
import { MAX_LLM_ACTIONS_PER_BATCH } from '../../models/LlmActionLimits';
import { agentRunStore } from '../../stores/agentRunStore';
import { aiActionHistoryStore, clearAiHistory } from '../../stores/aiActionHistoryStore';
import { appendChatMessage, chatStore, stopGenerating } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    getPendingActionConfirmation,
    pendingActionConfirmationStore,
} from '../../stores/pendingActionConfirmationStore';
import { readLastCommitRequest } from '../../transformers/readLastCommitRequest';
import { revertThreadCommit } from '../agentRequestOrchestration/revertThreadCommit';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentRunWorkLease } from '../agentRunWorkLease';
import { proposeAnswerSuggestion } from '../aiPanelActions/proposeAnswerSuggestion';
import { agentRunCancellation } from '../cancelAgentRun';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { expandMixRecipe } from '../expandMixRecipe';
import { getProjectContext } from '../getProjectContext';
import { parsePromptToActions } from '../parsePromptToActions';
import { planLastCommitContinuation } from '../planLastCommitContinuation';
import { getPlanningProviderSchemaContract } from '../planningProviderSchema';
import { type planPromptActions } from '../planPromptActions';
import { readChatThreadContext } from '../readChatThreadContext';
import { resumeAgentRunDecision } from '../resumeAgentRunDecision';
import { sendChatMessage as sendChatMessageWithoutDocumentFlush } from '../sendChatMessage';
import { submitAdmittedPromptRequest } from '../submitAdmittedPromptRequest';

import {
    configureAiWorkflowCommandPreflightFixture,
    resetAiWorkflowCommandPreflightFixture,
} from './aiWorkflowCommandPreflightFixture';
import { literalMetricIntakeTurn } from './metricGoalWorkflowFixture';

beforeEach(() => {
    fillCommandRegisteredPorts();
    setAutomationParameterRangeResolver(getAutomationParameterRange, getAutomationParameterUnavailableReason);
});

registerDeviceEnginePorts();

/**
 * AC-003 (#4380): a request relative to the thread's last commit compiles a new batch from the
 * committed batch itself — a further move bound to the committed values, the committed change's
 * group undo, or the same change on the tracks the request names — and never asks the provider to
 * derive the values again. Every row runs the chat route against the real stores, Command and CRDT
 * document, with only the provider scripted.
 */

type ProviderCall = { name: string; arguments: Record<string, unknown> };

const VOCALS_DOWN_3_DB: ProviderCall = { name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -3 } };
const MUTE_BASS: ProviderCall = { name: 'muteTrack', arguments: { trackId: 'track-bass', muted: true } };

/** What a provider re-deriving the continuation from scratch would propose: an absolute level. */
const REDERIVED_VOCALS_LEVEL: ProviderCall = {
    name: 'setTrackGain',
    arguments: { trackId: 'track-vocals', gainDb: -5 },
};

const runtimeMocks = vi.hoisted(() => ({
    // Device-chain topology stays on the real runtime path; only the per-parameter write to a live
    // node is stubbed, because the stubbed AudioParam objects carry no schedulable timeline.
    updateDeviceParam: vi.fn(),
    generateWebLlmCompletion: vi.fn(),
    getAllSidechainRoutes: vi.fn(() => []),
    resolveToasterPadBinding: vi.fn(() => null),
    setTrackGain: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackSoloGate: vi.fn(),
}));

/**
 * The live device chain is built with real Web Audio nodes. `src/setupTests.ts` stubs an
 * AudioContext with only the nodes the engine constructor needs, so the filter and panner nodes an
 * inserted device asks for are added here, exactly as the other device-committing AI workflow
 * suites do.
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
});

/**
 * Tearing a live strip down closes its meter worklet port, which the jsdom worklet stub in
 * `src/setupTests.ts` does not provide.
 */
vi.hoisted(() => {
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

const scriptState = { requestTurn: 0, planningTurn: 0 };
const chatPlanning = vi.hoisted(() => ({
    last: null as Awaited<ReturnType<typeof planPromptActions>>['result'] | null,
}));

vi.mock('../planPromptActions', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../planPromptActions')>();
    return {
        ...actual,
        planPromptActions: async (input: Parameters<typeof actual.planPromptActions>[0]) => {
            const planned = await actual.planPromptActions(input);
            chatPlanning.last = planned.result;
            return planned;
        },
    };
});

type GroupRevert = Awaited<ReturnType<typeof import('#/modules/Command/useCases').revertActionGroupAtomically>>;
type GroupRevertOptions = Parameters<typeof import('#/modules/Command/useCases').revertActionGroupAtomically>[1];

/**
 * What the next group revert ends in, in place of the replay: a batch committing with a warning or
 * one rejected, which Command's own spec pins from the batch result, as the chat must then report it.
 */
const revertMocks = vi.hoisted(() => ({
    outcome: null as ((options: GroupRevertOptions) => Promise<GroupRevert>) | null,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        revertActionGroupAtomically: (groupId: string, options: GroupRevertOptions) => {
            if (revertMocks.outcome !== null) {
                return revertMocks.outcome(options);
            }
            return actual.revertActionGroupAtomically(groupId, options);
        },
    };
});

vi.mock('../llmOrchestration/backendResolution/getBackendChain', () => ({ getBackendChain: () => ['webllm'] }));

vi.mock('../llmOrchestration/backendResolution/helpers', () => ({ resolveBackend: () => 'webllm' }));

vi.mock('../../repositories/webLlm/generateWebLlmCompletion', () => ({
    generateWebLlmCompletion: runtimeMocks.generateWebLlmCompletion,
}));

vi.mock('../../repositories/webLlm/isWebLlmLoaded', () => ({ isWebLlmLoaded: () => true }));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: runtimeMocks.updateDeviceParam,
    resolveToasterPadBinding: runtimeMocks.resolveToasterPadBinding,
    setTrackGain: runtimeMocks.setTrackGain,
    setTrackMute: runtimeMocks.setTrackMute,
    setTrackPan: runtimeMocks.setTrackPan,
    setTrackSoloGate: runtimeMocks.setTrackSoloGate,
}));

vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    getAllSidechainRoutes: runtimeMocks.getAllSidechainRoutes,
}));

const notificationEventBus = { emit: vi.fn(() => Promise.resolve()), on: vi.fn(() => () => undefined) };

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

function getTrack(id: string): Track {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === id);
    if (!track) {
        throw new Error(`Expected track ${id}`);
    }
    return track;
}

/** Rewrites one track in the store, as an edit made outside the planner would. */
function updateTrack(id: string, update: (track: Track) => Track): void {
    const current = trackStore.value!;
    const tracks = current.tracks.map((track) => (track.id === id ? update(track) : track));
    trackStore.set({ ...current, tracks });
}

function decibelsOf(trackId: string): number {
    return Math.round(20 * Math.log10(getTrack(trackId).gain) * 1000) / 1000;
}

function asCommandBatchProposal(calls: readonly ProviderCall[], refines?: string): ProviderCall {
    const proposal: ProviderCall = {
        name: 'command.batch.propose',
        arguments: {
            commands: calls.map((call) => ({ name: call.name, arguments: call.arguments })),
            plan: {
                semantic: { classification: 'simple', uncertainty: [] },
                objective: 'Apply the exact requested mix changes.',
                constraints: [],
                scope: {
                    targetIds: [
                        ...new Set(
                            calls.flatMap((call) =>
                                [call.arguments.trackId, call.arguments.busId].filter(
                                    (id): id is string => typeof id === 'string'
                                )
                            )
                        ),
                    ],
                    targetRanges: [],
                    protectedTargetIds: [],
                    protectedRanges: [],
                },
                capabilityIds: [...new Set(calls.map((call) => call.name))],
                assetIds: [],
                alternatives: [],
                validationStrategy: ['Validate exact track identities and values.'],
                stoppingConditions: ['Stop if any target precondition fails.'],
            },
        },
    };
    if (refines !== undefined) {
        proposal.arguments.refines = refines;
    }
    return proposal;
}

/**
 * The first provider turn admits the whole request; subsequent planning attempts discover command
 * schemas and propose. The attempts take the plans in order, and later attempts repeat the last plan.
 */
function scriptProvider(
    plans: ReadonlyArray<readonly ProviderCall[]>,
    refinement?: { planIndex: number; id: () => string }
): void {
    scriptState.requestTurn = 0;
    scriptState.planningTurn = 0;
    runtimeMocks.generateWebLlmCompletion.mockImplementation(async (systemPrompt: string, userMessage: string) => {
        if (scriptState.requestTurn === 0) {
            scriptState.requestTurn += 1;
            return JSON.stringify(literalMetricIntakeTurn(userMessage, systemPrompt));
        }
        scriptState.requestTurn += 1;
        const planIndex = Math.min(Math.floor(scriptState.planningTurn / 2), plans.length - 1);
        const plan = plans[planIndex];
        if (plan === undefined) {
            throw new Error('Expected a scripted planning run.');
        }
        if (scriptState.planningTurn % 2 === 0) {
            scriptState.planningTurn += 1;
            const names = [...new Set(plan.map((call) => call.name))];
            return JSON.stringify([{ name: 'agent.catalog.discover', arguments: { category: 'command', names } }]);
        }
        scriptState.planningTurn += 1;
        return JSON.stringify([
            asCommandBatchProposal(plan, refinement?.planIndex === planIndex ? refinement.id() : undefined),
        ]);
    });
}

async function sendChatMessage(prompt: string, options?: Parameters<typeof sendChatMessageWithoutDocumentFlush>[1]) {
    flushAutomergeStorageWrites();
    // Each chat request has its own required first-turn intake; planning corrections stay scripted in sequence.
    scriptState.requestTurn = 0;
    chatPlanning.last = null;
    await sendChatMessageWithoutDocumentFlush(prompt, options);
}

function providerCallCount(): number {
    return runtimeMocks.generateWebLlmCompletion.mock.calls.length;
}

function lastAssistantMessage() {
    return chatStore.value?.messages.findLast((message) => message.role === 'assistant');
}

function proposedIds(): string[] {
    return (pendingActionConfirmationStore.value?.confirmations ?? [])
        .filter((confirmation) => confirmation.status === 'proposed')
        .map((confirmation) => confirmation.id);
}

/** The newest commit's undo entries, as the undo history holds them applied. */
function newestCommittedActions() {
    const past = undoHistoryStore.value?.past ?? [];
    const groupId = past.at(-1)?.groupId;
    return past
        .filter((entry) => entry.groupId === groupId)
        .map((entry) => (entry.kind === 'action' ? entry.action : null));
}

/** Commits "turn Vocals down 3 dB" through the chat, which the risk policy applies directly. */
async function commitVocalsDown3Db(): Promise<void> {
    await sendChatMessage('Turn Vocals down 3 dB');
    expect(proposedIds()).toEqual([]);
    expect(decibelsOf('track-vocals')).toBe(-3);
    expect(readChatThreadContext()?.lastCommit?.standing).toBe('standing');
}

/** Commits a batch the risk policy puts to the user, by confirming its card. */
async function commitThroughCard(prompt: string): Promise<void> {
    await sendChatMessage(prompt);
    const [pendingId] = proposedIds();
    if (pendingId === undefined) {
        throw new Error(`Expected "${prompt}" to wait for approval: ${lastAssistantMessage()?.error ?? ''}`);
    }
    await expect(confirmPendingChatActions({ confirmationId: pendingId })).resolves.toEqual({ status: 'executed' });
    expect(readChatThreadContext()?.lastCommit?.standing).toBe('standing');
}

/** Confirms the card a request left waiting, when the risk policy put it to the user rather than committing it. */
async function confirmIfProposed(): Promise<void> {
    const [pendingId] = proposedIds();
    if (pendingId !== undefined) {
        await expect(confirmPendingChatActions({ confirmationId: pendingId })).resolves.toEqual({ status: 'executed' });
    }
}

function addTrack(track: Track, kind: Track['kind']): void {
    const current = trackStore.value!;
    trackStore.set({ ...current, tracks: [...current.tracks, { ...track, kind }] });
}

/**
 * Rewrites the newest commit's one undo entry to another forward action, as a commit of that command
 * would have left it: for command shapes the scripted chat route cannot commit on its own.
 */
function rewriteCommittedAction(action: { type: string; payload: Record<string, unknown> }): void {
    const history = undoHistoryStore.value!;
    const newest = history.past.at(-1);
    if (newest?.kind !== 'action') {
        throw new Error('Expected the newest commit to hold an action entry.');
    }
    const rewritten = { ...newest, action: { ...newest.action, ...action } } as typeof newest;
    const earlier = history.past.filter((entry) => entry.groupId !== newest.groupId);
    undoHistoryStore.set({ ...history, past: [...earlier, rewritten] });
}

/** Asserts the request changed nothing and never reached the provider. */
async function expectAnsweredWithoutChange(prompt: string, text: string): Promise<void> {
    const calls = providerCallCount();
    flushAutomergeStorageWrites();
    const revision = settlePendingProjectWritesAndCaptureRevision();
    const entries = undoHistoryStore.value?.past.length ?? 0;

    await sendChatMessage(prompt);

    expect(lastAssistantMessage()?.content).toContain(text);
    expect(providerCallCount()).toBe(calls);
    expect(settlePendingProjectWritesAndCaptureRevision()).toBe(revision);
    expect(undoHistoryStore.value?.past ?? []).toHaveLength(entries);
    expect(proposedIds()).toEqual([]);
}

const fixtureLifetime = createAcceptanceFixtureLifetime();
const admittedFixtures = new Set<string>();

type FixtureControlPhase = 'setup' | 'body' | 'cleanup';
let fixtureControl: {
    phase: FixtureControlPhase;
    gate: Promise<void>;
    release: () => void;
    snapshot: { tracks: typeof trackStore.value; document: ReturnType<typeof getCrdtDoc>; calls: number } | null;
    observed: {
        sameTracks: boolean;
        sameDocument: boolean;
        sameCalls: boolean;
        error: string;
        absentAfterCleanup?: boolean;
    } | null;
    events: string[];
} | null = null;

async function holdFixtureControl(phase: FixtureControlPhase): Promise<void> {
    const control = fixtureControl;
    if (control?.phase !== phase) {
        return;
    }
    control.snapshot = { tracks: trackStore.value, document: getCrdtDoc('root'), calls: providerCallCount() };
    control.events.push(`${phase} held`);
    await control.gate;
    control.events.push(`${phase} settled`);
}

describe('relative to the last commit', () => {
    beforeEach(() => fixtureLifetime.drain());
    beforeEach((context) =>
        fixtureLifetime.track(async () => {
            admittedFixtures.add(context.task.id);
            configureAiWorkflowCommandPreflightFixture();
            vi.clearAllMocks();
            configureAutomergeStoragePort(null);
            resetCrdtProjectAuthority('relative to last commit test');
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
            clearAiHistory();
            // Every run is persisted whole on each update, so runs left by earlier cases would slow this one.
            agentRunLifecycle.clear();
            clearPendingActionConfirmations();
            setArrangementEventBus({ emit: () => Promise.resolve() });
            setNotificationEventBus(notificationEventBus);
            macroStore.set({ macros: [], recording: false, currentRecording: [] });
            trackStore.set({
                tracks: [
                    createTrack('track-vocals', 'Vocals'),
                    createTrack('track-guitars', 'Guitars'),
                    createTrack('track-bass', 'Bass'),
                    createTrack('track-keys', 'Keys'),
                ],
                selectedTrackId: null,
                ghostClips: [],
            });
            automationStore.set({ lanes: [] });
            transportStore.set(defaultTransportState);
            chatStore.set({ messages: [], isGenerating: false, enableReasoning: true, chatMode: 'prompt' });
        })
    );

    afterEach((context) => {
        const control = fixtureControl;
        if (control && context.task.name === 'blocked successor') {
            try {
                const snapshot = control.snapshot;
                control.observed = {
                    sameTracks: snapshot !== null && trackStore.value === snapshot.tracks,
                    sameDocument: snapshot !== null && getCrdtDoc('root') === snapshot.document,
                    sameCalls: snapshot !== null && providerCallCount() === snapshot.calls,
                    error: context.task.result?.errors?.map((error) => error.message).join(' ') ?? '',
                };
                control.events.push('successor teardown');
            } finally {
                control.release();
            }
        }
        if (!admittedFixtures.has(context.task.id)) {
            if (control && context.task.name === 'blocked successor') {
                return fixtureLifetime.drain().then(() => {
                    if (control.observed) {
                        control.observed.absentAfterCleanup =
                            !admittedFixtures.has(context.task.id) &&
                            getCrdtDoc('root') === undefined &&
                            (trackStore.value?.tracks.length ?? 0) === 0;
                    }
                });
            }
            return undefined;
        }
        return fixtureLifetime.cleanup(async () => {
            if (context.task.name === 'held owner') {
                await holdFixtureControl('cleanup');
            }
            revertMocks.outcome = null;
            vi.restoreAllMocks();
            setNotificationEventBus({ emit: () => Promise.resolve(), on: () => () => undefined });
            clearUndoHistory();
            resetAiWorkflowCommandPreflightFixture();
            resetActionReplayAuthority();
            clearHandlerRegistry();
            clearAiHistory();
            agentRunLifecycle.clear();
            clearPendingActionConfirmations();
            trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
            automationStore.set({ lanes: [] });
            transportStore.set(defaultTransportState);
            configureAutomergeStoragePort(null);
            removeCrdtDoc('root');
            admittedFixtures.delete(context.task.id);
            if (control && context.task.name === 'held owner') {
                control.events.push('owner cleanup settled');
            }
        });
    });

    describe('continues a committed level relative to the committed value', () => {
        it.each([
            ['another 2 dB', -2, -5],
            ['2 dB more', -2, -5],
            ['make it 1 dB less than that', 1, -2],
            ['Please make it 1.5 dB less.', 1.5, -1.5],
        ])(
            '"%s" after a committed 3 dB cut moves Vocals by %s dB, never re-deriving its level',
            async (prompt, deltaDb, landed) => {
                scriptProvider([[VOCALS_DOWN_3_DB], [REDERIVED_VOCALS_LEVEL]]);
                await commitVocalsDown3Db();
                const calls = providerCallCount();

                await sendChatMessage(prompt);

                expect(providerCallCount()).toBe(calls);
                expect(newestCommittedActions()).toEqual([
                    {
                        type: 'setTrackGain',
                        payload: expect.objectContaining({ trackId: 'track-vocals', deltaDb }) as unknown,
                    },
                ]);
                expect(newestCommittedActions()[0]?.payload).not.toHaveProperty('gainDb');
                expect(decibelsOf('track-vocals')).toBe(landed);
                expect(readChatThreadContext()?.lastCommit?.standing).toBe('standing');
            }
        );

        it('chains: each continuation is the new last commit, continued from its own committed move', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();

            await sendChatMessage('another 2 dB');
            await sendChatMessage('another 2 dB');

            expect(decibelsOf('track-vocals')).toBe(-7);
            expect(undoHistoryStore.value?.past ?? []).toHaveLength(3);
            expect(new Set((undoHistoryStore.value?.past ?? []).map((entry) => entry.groupId)).size).toBe(3);
        });

        it('continues a committed level from that level, never from where the fader has moved since', async () => {
            scriptProvider([[{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gainDb: -6 } }]]);
            await sendChatMessage('Set Vocals gain to -6 dB');
            expect(decibelsOf('track-vocals')).toBe(-6);
            // The musician rides the fader back to unity after the commit; the commit still stands.
            await executeAppAction({
                type: 'setTrackGain',
                payload: { trackId: 'track-vocals', gain: 1, expectedGain: getTrack('track-vocals').gain },
            });
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('standing');
            const calls = providerCallCount();

            await sendChatMessage('2 dB less');

            expect(providerCallCount()).toBe(calls);
            expect(newestCommittedActions()).toEqual([
                {
                    type: 'setTrackGain',
                    payload: expect.objectContaining({ trackId: 'track-vocals', gainDb: -8 }) as unknown,
                },
            ]);
            expect(decibelsOf('track-vocals')).toBe(-8);
        });

        it('continues only the committed levels of a confirmed batch, leaving its other commands alone', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB, MUTE_BASS]]);
            await sendChatMessage('Turn Vocals down 3 dB and mute Bass');
            const [pendingId] = proposedIds();
            if (pendingId === undefined) {
                throw new Error('Expected the two-command batch to wait for approval.');
            }
            await expect(confirmPendingChatActions({ confirmationId: pendingId })).resolves.toEqual({
                status: 'executed',
            });
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('standing');

            await sendChatMessage('another 2 dB');

            expect(proposedIds()).toEqual([]);
            expect(newestCommittedActions()).toEqual([
                {
                    type: 'setTrackGain',
                    payload: expect.objectContaining({ trackId: 'track-vocals', deltaDb: -2 }) as unknown,
                },
            ]);
            expect(decibelsOf('track-vocals')).toBe(-5);
            expect(getTrack('track-bass').muted).toBe(true);
        });
    });

    describe('undoes the last commit as one group through the revert route', () => {
        it('reverts the committed run, and a second undo is a no-op', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB], [REDERIVED_VOCALS_LEVEL]]);
            await commitVocalsDown3Db();
            const committedGroupId = undoHistoryStore.value?.past.at(-1)?.groupId;
            const calls = providerCallCount();

            await sendChatMessage('undo that');

            expect(providerCallCount()).toBe(calls);
            expect(decibelsOf('track-vocals')).toBe(0);
            expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);
            expect(undoHistoryStore.value?.future.map((entry) => entry.groupId)).toEqual([committedGroupId]);
            expect(lastAssistantMessage()?.content).toContain('Undid the last committed change');
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('undone');

            await expectAnsweredWithoutChange('revert that', 'already undone');
            expect(decibelsOf('track-vocals')).toBe(0);
            expect(undoHistoryStore.value?.future).toHaveLength(1);
        });

        it('reverts a confirmed batch whole, leaving the commit before it applied', async () => {
            scriptProvider([
                [VOCALS_DOWN_3_DB],
                [{ name: 'setTrackGain', arguments: { trackId: 'track-keys', deltaDb: -2 } }, MUTE_BASS],
            ]);
            await commitVocalsDown3Db();
            await sendChatMessage('Turn Keys down 2 dB and mute Bass');
            const [pendingId] = proposedIds();
            await expect(confirmPendingChatActions({ confirmationId: pendingId ?? '' })).resolves.toEqual({
                status: 'executed',
            });
            expect(undoHistoryStore.value?.past ?? []).toHaveLength(3);
            const groupId = undoHistoryStore.value?.past.at(-1)?.groupId;
            const calls = providerCallCount();

            await sendChatMessage('Undo the last change, please.');

            expect(providerCallCount()).toBe(calls);
            expect(decibelsOf('track-keys')).toBe(0);
            expect(getTrack('track-bass').muted).toBe(false);
            expect(decibelsOf('track-vocals')).toBe(-3);
            expect(undoHistoryStore.value?.past ?? []).toHaveLength(1);
            expect(undoHistoryStore.value?.future ?? []).toHaveLength(2);
            expect(aiActionHistoryStore.value?.groups.find((group) => group.groupId === groupId)?.reverted).toBe(true);
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('undone');

            await expectAnsweredWithoutChange('undo that', 'already undone');
            expect(getTrack('track-bass').muted).toBe(false);
        });

        it('refuses the whole undo, changing nothing, when one committed command can no longer be undone', async () => {
            scriptProvider([[{ name: 'setTrackGain', arguments: { trackId: 'track-keys', deltaDb: -2 } }, MUTE_BASS]]);
            await commitThroughCard('Turn Keys down 2 dB and mute Bass');
            const groupId = undoHistoryStore.value?.past.at(-1)?.groupId;
            await executeAppAction({ type: 'removeTrack', payload: { trackId: 'track-keys' } });
            expect(trackStore.value?.tracks.some((track) => track.id === 'track-keys')).toBe(false);
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('standing');
            const past = undoHistoryStore.value?.past.map((entry) => entry.id);

            await expectAnsweredWithoutChange('undo that', 'nothing was undone');

            expect(lastAssistantMessage()?.error).toContain('project has changed');
            expect(getTrack('track-bass').muted).toBe(true);
            expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual(past);
            expect(undoHistoryStore.value?.future ?? []).toEqual([]);
            expect(aiActionHistoryStore.value?.groups.find((group) => group.groupId === groupId)?.reverted).toBe(false);
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('standing');
        });

        it('reads the group again when it runs, refusing one no longer applied whole or out of the AI history', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            const groupId = undoHistoryStore.value?.past.at(-1)?.groupId ?? '';
            const groups = aiActionHistoryStore.value?.groups ?? [];

            aiActionHistoryStore.set({ ...aiActionHistoryStore.value!, groups: [] });
            await expect(revertThreadCommit(groupId)).resolves.toMatchObject({
                status: 'refused',
                reason: expect.stringContaining('AI history no longer holds') as unknown,
            });
            aiActionHistoryStore.set({ ...aiActionHistoryStore.value!, groups });
            await undo();
            await expect(revertThreadCommit(groupId)).resolves.toMatchObject({
                status: 'refused',
                reason: expect.stringContaining('no longer stands') as unknown,
            });
            expect(undoHistoryStore.value?.future).toHaveLength(1);
            expect(decibelsOf('track-vocals')).toBe(0);
        });

        it('refuses the undo in preview mode, which never changes the project', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();

            await sendChatMessage('undo that', { mode: 'preview' });

            expect(lastAssistantMessage()?.content).toContain('cannot commit actions');
            expect(decibelsOf('track-vocals')).toBe(-3);
            expect(undoHistoryStore.value?.future ?? []).toHaveLength(0);
        });
    });

    describe('re-targets the committed change to the tracks the request names', () => {
        it('applies the committed move to the Guitars, leaving the committed Vocals where they are', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB], [REDERIVED_VOCALS_LEVEL]]);
            await commitVocalsDown3Db();
            const calls = providerCallCount();

            await sendChatMessage('do the same to the Guitars');

            expect(providerCallCount()).toBe(calls);
            expect(newestCommittedActions()).toEqual([
                {
                    type: 'setTrackGain',
                    payload: expect.objectContaining({ trackId: 'track-guitars', deltaDb: -3 }) as unknown,
                },
            ]);
            expect(decibelsOf('track-guitars')).toBe(-3);
            expect(decibelsOf('track-vocals')).toBe(-3);
        });

        it('reads "&" in a too list as joining two tracks', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB], [REDERIVED_VOCALS_LEVEL]]);
            await commitVocalsDown3Db();
            const calls = providerCallCount();

            await sendChatMessage('Bass & Keys too');

            expect(providerCallCount()).toBe(calls);
            const [repeatId] = proposedIds();
            const repeat = pendingActionConfirmationStore.value?.confirmations.find(
                (confirmation) => confirmation.id === repeatId
            );
            expect(repeat?.actions.map((action) => [action.type, action.payload])).toEqual([
                ['setTrackGain', expect.objectContaining({ trackId: 'track-bass', deltaDb: -3 })],
                ['setTrackGain', expect.objectContaining({ trackId: 'track-keys', deltaDb: -3 })],
            ]);
            await expect(confirmPendingChatActions({ confirmationId: repeatId ?? '' })).resolves.toEqual({
                status: 'executed',
            });
            expect(decibelsOf('track-bass')).toBe(-3);
            expect(decibelsOf('track-keys')).toBe(-3);
            expect(decibelsOf('track-vocals')).toBe(-3);
        });

        it('repeats every command of a confirmed batch on each named track', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB, MUTE_BASS]]);
            await sendChatMessage('Turn Vocals down 3 dB and mute Bass');
            const [pendingId] = proposedIds();
            await confirmPendingChatActions({ confirmationId: pendingId ?? '' });
            const calls = providerCallCount();

            await sendChatMessage('now Guitars and Keys too');

            expect(providerCallCount()).toBe(calls);
            const [repeatId] = proposedIds();
            const repeat = pendingActionConfirmationStore.value?.confirmations.find(
                (confirmation) => confirmation.id === repeatId
            );
            expect(repeat?.actions.map((action) => [action.type, action.payload])).toEqual([
                ['setTrackGain', expect.objectContaining({ trackId: 'track-guitars', deltaDb: -3 })],
                ['muteTrack', expect.objectContaining({ trackId: 'track-guitars', muted: true })],
                ['setTrackGain', expect.objectContaining({ trackId: 'track-keys', deltaDb: -3 })],
                ['muteTrack', expect.objectContaining({ trackId: 'track-keys', muted: true })],
            ]);
            await confirmPendingChatActions({ confirmationId: repeatId ?? '' });
            expect(decibelsOf('track-guitars')).toBe(-3);
            expect(decibelsOf('track-keys')).toBe(-3);
            expect(getTrack('track-guitars').muted).toBe(true);
            expect(getTrack('track-keys').muted).toBe(true);
        });

        it('leaves "mute Bass too" to ordinary planning, since it names an action of its own', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB], [MUTE_BASS]]);
            await commitVocalsDown3Db();
            const calls = providerCallCount();

            await sendChatMessage('mute Bass too');

            expect(providerCallCount()).toBeGreaterThan(calls);
            expect(getTrack('track-bass').muted).toBe(true);
            expect(getTrack('track-bass').gain).toBe(1);
        });

        it.each([
            ['solo Bass too', 'track-solo', 'Solo'],
            ['Solo Bass as well', 'track-solo', 'Solo'],
            ['mute Bass too', 'track-mute', 'Mute'],
        ])(
            'leaves "%s" to ordinary planning though its leading action word is also a track name',
            async (prompt, trackId, name) => {
                addTrack(createTrack(trackId, name), 'audio');
                scriptProvider([[VOCALS_DOWN_3_DB], [MUTE_BASS]]);
                await commitVocalsDown3Db();
                const calls = providerCallCount();

                await sendChatMessage(prompt);

                expect(providerCallCount()).toBeGreaterThan(calls);
                expect(decibelsOf(trackId)).toBe(0);
                expect(decibelsOf('track-bass')).toBe(0);
                expect(decibelsOf('track-vocals')).toBe(-3);
            }
        );

        /** The gain moves a proposal awaiting approval holds, by track. */
        function proposedGainMoves(): string[] {
            const proposed = (pendingActionConfirmationStore.value?.confirmations ?? []).filter(
                (confirmation) => confirmation.status === 'proposed'
            );
            return proposed
                .flatMap((confirmation) => confirmation.actions)
                .flatMap((action) => (action.type === 'setTrackGain' ? [action.payload.trackId] : []));
        }

        describe.each(['a standing commit', 'no commit in the chat'])(
            'with %s, two names side by side with no joiner are no list, so a too request is planned as any request',
            (state) => {
                it.each([
                    ['Delete Bass too', 'Delete'],
                    ['Freeze Bass too', 'Freeze'],
                    ['Export Bass too', 'Export'],
                    ['Remove Bass as well', 'Remove'],
                    ['Bounce Bass too', 'Bounce'],
                    ['the Bass guitar too', null],
                    ['Keys Bass too', null],
                ])('"%s"', async (prompt, verbTrack) => {
                    if (verbTrack !== null) {
                        addTrack(createTrack(`track-${verbTrack.toLowerCase()}`, verbTrack), 'audio');
                    }
                    if (state === 'a standing commit') {
                        scriptProvider([[VOCALS_DOWN_3_DB], [MUTE_BASS]]);
                        await commitVocalsDown3Db();
                    } else {
                        scriptProvider([[MUTE_BASS]]);
                    }
                    const calls = providerCallCount();

                    await sendChatMessage(prompt);

                    expect(providerCallCount()).toBeGreaterThan(calls);
                    expect(proposedGainMoves()).toEqual([]);
                    expect(decibelsOf('track-bass')).toBe(0);
                });
            }
        );

        it.each(['do the same to Bass Keys', 'do the same to the Bass guitar'])(
            'asks when "%s" names two tracks side by side with no joiner',
            async (prompt) => {
                scriptProvider([[VOCALS_DOWN_3_DB]]);
                await commitVocalsDown3Db();

                await expectAnsweredWithoutChange(prompt, 'not a list of this project');
            }
        );

        it.each(['Bass and Keys too', 'Bass, Keys too', 'Bass & Keys too', 'do the same to both Bass and Keys'])(
            're-targets "%s", whose joiner makes it a list',
            async (prompt) => {
                scriptProvider([[VOCALS_DOWN_3_DB], [REDERIVED_VOCALS_LEVEL]]);
                await commitVocalsDown3Db();
                const calls = providerCallCount();

                await sendChatMessage(prompt);

                expect(providerCallCount()).toBe(calls);
                expect(proposedGainMoves()).toEqual(['track-bass', 'track-keys']);
            }
        );

        /** Leaves the thread's last commit in the named state before an ordinary `too` request. */
        async function leaveThreadIn(state: string): Promise<void> {
            if (state === 'no commit in the chat') {
                return;
            }
            await commitVocalsDown3Db();
            if (state === 'an undone commit') {
                await undo();
            }
            if (state === 'a commit of unknown standing') {
                clearUndoHistory();
            }
            if (state === 'a commit the history holds partly as callbacks') {
                const history = undoHistoryStore.value!;
                undoHistoryStore.set({
                    ...history,
                    past: history.past.map((entry) => ({
                        id: entry.id,
                        label: entry.label,
                        timestamp: entry.timestamp,
                        source: entry.source,
                        groupId: entry.groupId,
                        kind: 'callback' as const,
                        undo: () => undefined,
                        redo: () => undefined,
                    })),
                });
            }
        }

        describe.each([
            'no commit in the chat',
            'an undone commit',
            'a commit of unknown standing',
            'a commit the history holds partly as callbacks',
        ])('with %s, a too or as-well request naming an action of its own is planned as any request', (state) => {
            it.each([
                ['mute Bass too', MUTE_BASS, () => getTrack('track-bass').muted],
                [
                    'mute the Keys as well',
                    { name: 'muteTrack', arguments: { trackId: 'track-keys', muted: true } },
                    () => getTrack('track-keys').muted,
                ],
                [
                    'turn the Bass down 3 dB too',
                    { name: 'setTrackGain', arguments: { trackId: 'track-bass', deltaDb: -3 } },
                    () => decibelsOf('track-bass') === -3,
                ],
            ])('"%s"', async (prompt, call, landed) => {
                scriptProvider([[VOCALS_DOWN_3_DB], [call]]);
                if (state === 'no commit in the chat') {
                    scriptProvider([[call]]);
                }
                await leaveThreadIn(state);
                const calls = providerCallCount();

                await sendChatMessage(prompt);

                expect(providerCallCount()).toBeGreaterThan(calls);
                expect(lastAssistantMessage()?.error).toBeUndefined();
                expect(landed()).toBe(true);
            });
        });

        describe('reads the target list in a closed word set', () => {
            /**
             * The tracks a standing commit's re-target reaches: one track is committed directly, several
             * wait on a card, so both the committed and the proposed gain moves count.
             */
            async function retargetedTracks(
                prompt: string,
                extraTracks: ReadonlyArray<readonly [string, string]> = []
            ) {
                for (const [id, name] of extraTracks) {
                    addTrack(createTrack(id, name), 'audio');
                }
                scriptProvider([[VOCALS_DOWN_3_DB], [REDERIVED_VOCALS_LEVEL]]);
                await commitVocalsDown3Db();
                const calls = providerCallCount();

                await sendChatMessage(prompt);

                expect(providerCallCount()).toBe(calls);
                const committed = (trackStore.value?.tracks ?? [])
                    .map((track) => track.id)
                    .filter((id) => id !== 'track-vocals' && decibelsOf(id) === -3);
                return [...committed, ...proposedGainMoves()].toSorted();
            }

            it.each([
                ['Bass track too', [], ['track-bass']],
                ['the Bass and Keys tracks too', [], ['track-bass', 'track-keys']],
                ['both Bass and Keys too', [], ['track-bass', 'track-keys']],
                ['same to Keys', [], ['track-keys']],
                ['same for Keys', [], ['track-keys']],
                ['do the same to Keys.', [], ['track-keys']],
                ['do the same to Keys!', [], ['track-keys']],
                ['Bass and Bass too', [], ['track-bass']],
                ['Thanks, Bass too', [['track-thanks', 'Thanks']], ['track-bass']],
                ['Thank you, Bass too', [['track-thanks', 'Thanks']], ['track-bass']],
                ['Thanks too', [['track-thanks', 'Thanks']], ['track-thanks']],
                ['Thanks and Bass too', [['track-thanks', 'Thanks']], ['track-bass', 'track-thanks']],
                ['Bass too, thanks', [['track-thanks', 'Thanks']], ['track-bass']],
                ['Rhythm and Lead too', [['track-rhythm-lead', 'Rhythm and Lead']], ['track-rhythm-lead']],
                ['Pads too', [['track-pad', 'Pad']], ['track-pad']],
            ] as const)('re-targets "%s" to the tracks it names, once each', async (prompt, extraTracks, expected) => {
                await expect(retargetedTracks(prompt, extraTracks)).resolves.toEqual(expected);
            });

            it.each([
                ['Bass track Keys too', []],
                ['Thanks Bass too', [['track-thanks', 'Thanks']]],
                ['do the same to Keys?', []],
                ['same for Keys?', []],
                ['apply that recipe to Keys?', []],
                ['Bass too?', []],
                ['Bass too :)', []],
            ] as const)('plans "%s" as any request, since it is no list', async (prompt, extraTracks) => {
                for (const [id, name] of extraTracks) {
                    addTrack(createTrack(id, name), 'audio');
                }
                scriptProvider([[VOCALS_DOWN_3_DB], [MUTE_BASS]]);
                await commitVocalsDown3Db();
                const calls = providerCallCount();

                await sendChatMessage(prompt);

                expect(providerCallCount()).toBeGreaterThan(calls);
                expect(proposedGainMoves()).toEqual([]);
                expect(decibelsOf('track-keys')).toBe(0);
                expect(decibelsOf('track-bass')).toBe(0);
            });

            it('reads "Thanks, undo that" as an undo behind a courtesy opener', async () => {
                addTrack(createTrack('track-thanks', 'Thanks'), 'audio');
                scriptProvider([[VOCALS_DOWN_3_DB]]);
                await commitVocalsDown3Db();

                await sendChatMessage('Thanks, undo that');

                expect(decibelsOf('track-vocals')).toBe(0);
            });

            it.each(['do the same to Keys :)', 'same to you'])(
                'asks for the tracks when "%s" leaves a word the list does not read',
                async (prompt) => {
                    scriptProvider([[VOCALS_DOWN_3_DB]]);
                    await commitVocalsDown3Db();

                    await expectAnsweredWithoutChange(prompt, 'is not a list of this project');
                }
            );

            it('asks which track a stretch two differently named tracks read equally means', async () => {
                addTrack(createTrack('track-lead-guitar', 'Lead Guitar'), 'audio');
                addTrack(createTrack('track-guitar-lead', 'Guitar Lead'), 'audio');
                scriptProvider([[VOCALS_DOWN_3_DB]]);
                await commitVocalsDown3Db();

                await expectAnsweredWithoutChange(
                    'Lead Guitar Lead too',
                    '"Lead Guitar Lead" names more than one track. 1. Which track should take the last change: Lead Guitar or Guitar Lead?'
                );
            });
        });
    });

    describe('refuses or asks, and changes nothing', () => {
        it.each([
            ['another 2 dB', 'no committed change to continue'],
            ['undo that', 'no committed change to undo'],
            ['do the same to the Guitars', 'no committed change to repeat'],
        ])('"%s" with no commit in the chat', async (prompt, text) => {
            scriptProvider([[REDERIVED_VOCALS_LEVEL]]);

            await expectAnsweredWithoutChange(prompt, text);
        });

        it('a continuation of an undone commit', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            await undo();
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('undone');

            await expectAnsweredWithoutChange('another 2 dB', 'was undone');
            await expectAnsweredWithoutChange('do the same to the Guitars', 'was undone');
            expect(decibelsOf('track-vocals')).toBe(0);
        });

        it('an undo or continuation of a commit whose standing the undo history no longer shows', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            clearUndoHistory();
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('unknown');

            await expectAnsweredWithoutChange('undo that', 'no longer shows whether');
            await expectAnsweredWithoutChange('another 2 dB', 'no longer shows whether');
            expect(decibelsOf('track-vocals')).toBe(-3);
        });

        it('a continuation whose committed target is gone from the project', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            const current = trackStore.value!;
            trackStore.set({ ...current, tracks: current.tracks.filter((track) => track.id !== 'track-vocals') });
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('standing');

            await expectAnsweredWithoutChange('another 2 dB', 'no longer in the project');
        });

        it.each([
            ['a bit more', 'How many decibels more?'],
            ['less', 'How many decibels less?'],
        ])('an ambiguous continuation "%s" asks how much', async (prompt, question) => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();

            await expectAnsweredWithoutChange(prompt, question);
            expect(decibelsOf('track-vocals')).toBe(-3);
        });

        it('"another" against a committed level, which has no way to go, asks which way', async () => {
            scriptProvider([[{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gainDb: -6 } }]]);
            await sendChatMessage('Set Vocals gain to -6 dB');

            await expectAnsweredWithoutChange('another 2 dB', 'Should it go up or down?');
            expect(decibelsOf('track-vocals')).toBe(-6);
        });

        it.each([
            ['3 dB less', 'undo that'],
            ['4 dB less', 'would reverse it'],
        ])('"%s" against a committed 3 dB cut, which would cancel or reverse it', async (prompt, text) => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();

            await expectAnsweredWithoutChange(prompt, text);
        });

        it('a continuation of a commit that sets no level in decibels', async () => {
            scriptProvider([[MUTE_BASS]]);
            await sendChatMessage('mute Bass');
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('standing');

            await expectAnsweredWithoutChange('another 2 dB', 'sets no level in decibels');
        });

        it('a re-target naming the committed track, or a stretch it cannot read as tracks', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();

            await expectAnsweredWithoutChange('do the same to Vocals', 'already took the last committed change');
            await expectAnsweredWithoutChange('do the same to the snare', 'not a list of this project');
            expect(decibelsOf('track-vocals')).toBe(-3);
        });

        it('a 0 dB continuation, which changes nothing', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();

            await expectAnsweredWithoutChange('0 dB more', 'leaves every committed level where it is');
        });

        it('a continuation of a batch that moved one level and set another asks which to change', async () => {
            scriptProvider([
                [VOCALS_DOWN_3_DB, { name: 'setTrackGain', arguments: { trackId: 'track-bass', gainDb: -6 } }],
            ]);
            await commitThroughCard('Turn Vocals down 3 dB and set Bass gain to -6 dB');

            await expectAnsweredWithoutChange('2 dB more', 'moved some levels and set others');
        });

        it('a continuation or re-target of a change that created a send, which would create another', async () => {
            addTrack(createTrack('track-reverb', 'Reverb'), 'bus');
            scriptProvider([
                [{ name: 'addSend', arguments: { trackId: 'track-vocals', busId: 'track-reverb', levelDb: -12 } }],
            ]);
            await commitThroughCard('Send Vocals to Reverb at -12 dB');
            expect(getTrack('track-vocals').sends).toHaveLength(1);

            await expectAnsweredWithoutChange('2 dB less', 'sets no level in decibels');
            await expectAnsweredWithoutChange('do the same to Bass', 'cannot be repeated on other tracks');
            expect(getTrack('track-vocals').sends).toHaveLength(1);
            expect(getTrack('track-bass').sends).toHaveLength(0);
        });

        it.each([
            ['a send', { type: 'setSend', payload: { trackId: 'track-vocals', busId: 'track-reverb', deltaDb: -3 } }],
            ['the master', { type: 'setMasterGain', payload: { deltaDb: -3 } }],
        ])("a re-target of a committed move of %s, which is no one track's own setting", async (_label, action) => {
            addTrack(createTrack('track-reverb', 'Reverb'), 'bus');
            scriptProvider([
                [{ name: 'addSend', arguments: { trackId: 'track-vocals', busId: 'track-reverb', levelDb: -12 } }],
            ]);
            await commitThroughCard('Send Vocals to Reverb at -12 dB');
            rewriteCommittedAction(action);

            await expectAnsweredWithoutChange('do the same to Bass', 'cannot be repeated on other tracks');
        });

        it('continues a committed send move on the committed track and bus', async () => {
            addTrack(createTrack('track-reverb', 'Reverb'), 'bus');
            scriptProvider([
                [{ name: 'addSend', arguments: { trackId: 'track-vocals', busId: 'track-reverb', levelDb: -12 } }],
            ]);
            await commitThroughCard('Send Vocals to Reverb at -12 dB');
            rewriteCommittedAction({
                type: 'setSend',
                payload: { trackId: 'track-vocals', busId: 'track-reverb', deltaDb: -3 },
            });
            const calls = providerCallCount();

            await sendChatMessage('another 2 dB');

            expect(providerCallCount()).toBe(calls);
            const [continuationId] = proposedIds();
            const continuation = pendingActionConfirmationStore.value?.confirmations.find(
                (confirmation) => confirmation.id === continuationId
            );
            expect(continuation?.actions.map((action) => [action.type, action.payload])).toEqual([
                ['setSend', expect.objectContaining({ trackId: 'track-vocals', busId: 'track-reverb', deltaDb: -2 })],
            ]);
        });

        it('a re-target of a change that created an automation lane', async () => {
            registerHandlerMap(getAutomationHandlers());
            scriptProvider([
                [{ name: 'addAutomationLane', arguments: { trackId: 'track-bass', parameterId: 'gain' } }],
            ]);
            await sendChatMessage('Add automation lane for Bass gain');
            const [pendingId] = proposedIds();
            if (pendingId !== undefined) {
                await confirmPendingChatActions({ confirmationId: pendingId });
            }
            expect(automationStore.value?.lanes.map((lane) => lane.trackId)).toEqual(['track-bass']);
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('standing');

            await expectAnsweredWithoutChange('do the same to Keys', 'cannot be repeated on other tracks');
            expect(automationStore.value?.lanes.map((lane) => lane.trackId)).toEqual(['track-bass']);
        });

        it('a re-target to a track that cannot take the committed change', async () => {
            addTrack(createTrack('track-master', 'Master'), 'master');
            scriptProvider([[{ name: 'removeTrack', arguments: { trackId: 'track-bass' } }]]);
            await commitThroughCard('Remove the Bass track');
            expect(trackStore.value?.tracks.some((track) => track.id === 'track-bass')).toBe(false);

            await expectAnsweredWithoutChange('do the same to the Master', 'cannot take the committed');
            expect(trackStore.value?.tracks.some((track) => track.id === 'track-master')).toBe(true);
        });

        it('a re-target naming a stretch two tracks share asks which one', async () => {
            addTrack(createTrack('track-keys-2', 'Keys'), 'audio');
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();

            await expectAnsweredWithoutChange('do the same to Keys', 'Which track should take the last change');
        });

        it('a re-target larger than one batch', async () => {
            const strings = Array.from({ length: 13 }, (_, index) =>
                createTrack(`track-strings-${String(index + 1)}`, `Strings ${String(index + 1)}`)
            );
            for (const track of strings) {
                addTrack(track, 'audio');
            }
            scriptProvider([[VOCALS_DOWN_3_DB, MUTE_BASS]]);
            await commitThroughCard('Turn Vocals down 3 dB and mute Bass');

            await expectAnsweredWithoutChange(
                `do the same to ${strings.map((track) => track.name).join(', ')}`,
                'more than one batch'
            );
        });

        it('a commit whose revert group the undo history holds only in part as commands', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB, MUTE_BASS]]);
            await commitThroughCard('Turn Vocals down 3 dB and mute Bass');
            const history = undoHistoryStore.value!;
            const groupId = history.past.at(-1)?.groupId;
            const mute = history.past.findLast(
                (entry) => entry.groupId === groupId && entry.kind === 'action' && entry.action.type === 'muteTrack'
            );
            const asCallback = (entry: (typeof history.past)[number]) => ({
                id: entry.id,
                label: entry.label,
                timestamp: entry.timestamp,
                source: entry.source,
                groupId: entry.groupId,
                kind: 'callback' as const,
                undo: () => undefined,
                redo: () => undefined,
            });
            undoHistoryStore.set({
                ...history,
                past: history.past.map((entry) => (entry === mute ? asCallback(entry) : entry)),
            });
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('standing');

            await expectAnsweredWithoutChange('another 2 dB', 'no longer holds the last committed change as one group');
        });

        it.each([
            ['no commit in the chat', 'no committed change to repeat'],
            ['an undone commit', 'was undone'],
            ['a commit of unknown standing', 'no longer shows whether'],
        ])('a too list of track names with %s', async (state, text) => {
            scriptProvider([[VOCALS_DOWN_3_DB], [MUTE_BASS]]);
            if (state !== 'no commit in the chat') {
                await commitVocalsDown3Db();
            }
            if (state === 'an undone commit') {
                await undo();
            }
            if (state === 'a commit of unknown standing') {
                clearUndoHistory();
            }

            await expectAnsweredWithoutChange('now Guitars and Keys too', text);
        });

        describe('pending card refinement', () => {
            let pendingId = '';
            let pendingCard: ReturnType<typeof getPendingActionConfirmation>;
            let calls: number;
            let revision: ReturnType<typeof settlePendingProjectWritesAndCaptureRevision>;
            let entries: number;

            beforeEach(
                () =>
                    fixtureLifetime.track(async () => {
                        const refinedVocals: ProviderCall = {
                            name: 'setTrackGain',
                            arguments: { trackId: 'track-vocals', deltaDb: -5 },
                        };
                        scriptProvider(
                            [[VOCALS_DOWN_3_DB], [VOCALS_DOWN_3_DB, MUTE_BASS], [refinedVocals, MUTE_BASS]],
                            {
                                planIndex: 2,
                                id: () => pendingId,
                            }
                        );
                        await commitVocalsDown3Db();
                        await sendChatMessage('Turn Vocals down 3 dB and mute Bass');
                        expect(proposedIds()).toHaveLength(1);
                        pendingId = proposedIds()[0]!;
                        pendingCard = structuredClone(getPendingActionConfirmation(pendingId));
                        calls = providerCallCount();
                        revision = settlePendingProjectWritesAndCaptureRevision();
                        entries = undoHistoryStore.value?.past.length ?? 0;
                    }),
                15_000
            );

            it('leaves a pending card to its own refinement, never continuing the commit beneath it', () =>
                fixtureLifetime.track(async () => {
                    await sendChatMessage('another 2 dB');

                    expect(providerCallCount()).toBeGreaterThan(calls);
                    expect(decibelsOf('track-vocals')).toBe(-3);
                    expect(chatPlanning.last?.planningOutcome).toEqual({
                        kind: 'clarify',
                        reason: 'The refinement leaves part of the change it asks for open.',
                        questions: [
                            'What should the value be? "another" beside 2 dB does not say; state the new value alone, as in "make it 2 dB".',
                        ],
                    });
                    expect(getTrack('track-bass').muted).toBe(false);
                    expect(settlePendingProjectWritesAndCaptureRevision()).toBe(revision);
                    expect(undoHistoryStore.value?.past ?? []).toHaveLength(entries);
                    expect(proposedIds()).toHaveLength(1);
                    expect(getPendingActionConfirmation(pendingId)).toEqual(pendingCard);
                }));
        });
    });

    describe('re-targets a committed recipe by expanding it again on the named tracks', () => {
        /** A factory preset recipe that names no role, so it serves any source track. */
        const ROLE_LESS_RECIPE = 'preset:fx-eq-high-cut:warm';

        // The engine keeps live strips for the process, so a device one case committed would make the
        // next case's device-chain delta disagree with the runtime graph it starts from.
        afterEach(() => {
            for (const track of trackStore.value?.tracks ?? []) {
                removeTrackStrip(track.id);
            }
        });

        function catalogRecipe(recipeId: string) {
            const recipe = getMixRecipeCatalog().recipes.find((candidate) => candidate.id === recipeId);
            if (recipe === undefined) {
                throw new Error(`Expected recipe ${recipeId} in the catalogue`);
            }
            return recipe;
        }

        /**
         * Commits a recipe on Vocals through the route that adopts one: an answer's suggestion taken up
         * with "Propose this", then confirmed, so the card records the recipe as an expansion adopts it.
         */
        async function commitRecipeOnVocals(recipeId = ROLE_LESS_RECIPE): Promise<void> {
            const messageId = `answer-${recipeId}`;
            appendChatMessage({
                id: messageId,
                role: 'assistant',
                content: 'An answer offering one recipe.',
                timestamp: Date.now(),
                projectId: captureProjectIdentity(),
                projectRevision: captureProjectRevision(),
                answerSuggestion: {
                    recipeId,
                    recipeTitle: catalogRecipe(recipeId).title,
                    targetId: 'track-vocals',
                    targetName: 'Vocals',
                    recipeRole: 'vocal',
                    roleSource: 'argument',
                },
            });
            await expect(proposeAnswerSuggestion(messageId)).resolves.toBe('requested');
            const [pendingId] = proposedIds();
            if (pendingId === undefined) {
                throw new Error(`Expected the recipe to wait for approval: ${lastAssistantMessage()?.error ?? ''}`);
            }
            await expect(confirmPendingChatActions({ confirmationId: pendingId })).resolves.toEqual({
                status: 'executed',
            });
            expect(getTrack('track-vocals').devices.length).toBeGreaterThan(0);
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('standing');
        }

        function proposedCard() {
            const [id] = proposedIds();
            return pendingActionConfirmationStore.value?.confirmations.find((confirmation) => confirmation.id === id);
        }

        /** Rewrites what the committed card recorded as adopted, as an older or other expansion would have. */
        function rewriteCommittedRecipes(
            rewrite: (
                recipes: Array<{ recipeId: string; title: string; targetId: string; presetVersion?: string }>
            ) => Array<{ recipeId: string; title: string; targetId: string; presetVersion?: string }>
        ): void {
            const state = pendingActionConfirmationStore.value!;
            pendingActionConfirmationStore.set({
                ...state,
                confirmations: state.confirmations.map((confirmation) => {
                    const { approvalSnapshot } = confirmation;
                    if (approvalSnapshot.adoptedRecipes === undefined) {
                        return confirmation;
                    }
                    return {
                        ...confirmation,
                        approvalSnapshot: {
                            ...approvalSnapshot,
                            adoptedRecipes: rewrite(approvalSnapshot.adoptedRecipes),
                        },
                    };
                }),
            });
        }

        /**
         * Adds one more command to the committed recipe's undo group, as a provider command written
         * beside the adopted expansion would have committed in the same batch.
         */
        function commitBesideRecipe(action: { type: string; payload: Record<string, unknown> }, label: string): void {
            const history = undoHistoryStore.value!;
            const newest = history.past.at(-1);
            if (newest?.kind !== 'action') {
                throw new Error('Expected the newest commit to hold an action entry.');
            }
            const beside = { ...newest, label, action: { ...newest.action, ...action } } as typeof newest;
            undoHistoryStore.set({ ...history, past: [...history.past, beside] });
        }

        it('refuses to repeat a recipe committed beside a parameter write the recipe did not produce, naming it', async () => {
            await commitRecipeOnVocals();
            updateTrack('track-vocals', (track) => ({
                ...track,
                devices: [
                    {
                        id: 'device-provider-eq',
                        name: 'EQ',
                        type: 'builtin-eq',
                        bypassed: false,
                        parameterValues: { 'eq-low-freq': 120 },
                    },
                    ...track.devices,
                ],
            }));
            commitBesideRecipe(
                {
                    type: 'setDeviceParameter',
                    payload: { deviceId: 'device-provider-eq', paramId: 'eq-low-freq', value: 120 },
                },
                'Set EQ Low Freq to 120 Hz'
            );

            await expectAnsweredWithoutChange(
                'do the same to the Guitars',
                'holds "Set EQ Low Freq to 120 Hz", which the recipe'
            );
        });

        /**
         * Rewrites the committed recipe's parameter writes to the values a provider chose inside each
         * window, as a commit of `recipe.expand` with supplied values would hold them; a null value
         * drops that write, as an insert leaves out a value its added device already holds.
         */
        function rewriteCommittedWrites(values: Readonly<Record<string, number | null>>): void {
            const history = undoHistoryStore.value!;
            const groupId = history.past.at(-1)?.groupId;
            const past = history.past.flatMap((entry) => {
                if (entry.groupId !== groupId || entry.kind !== 'action') {
                    return [entry];
                }
                const { payload } = entry.action as { type: string; payload: Record<string, unknown> };
                const paramId = typeof payload.paramId === 'string' ? payload.paramId : undefined;
                if (paramId === undefined || !(paramId in values)) {
                    return [entry];
                }
                const value = values[paramId];
                if (value === null || value === undefined) {
                    return [];
                }
                return [{ ...entry, action: { ...entry.action, payload: { ...payload, value } } } as typeof entry];
            });
            undoHistoryStore.set({ ...history, past });
        }

        /** A second vocal source, named as a backing vocal so a vocal recipe serves it. */
        function addBackingVocals(): void {
            const current = trackStore.value!;
            trackStore.set({ ...current, tracks: [...current.tracks, createTrack('track-bgv', 'BGV')] });
        }

        function proposedWrites(): Record<string, unknown> {
            return Object.fromEntries(
                (proposedCard()?.actions ?? []).flatMap((action) =>
                    action.type === 'setDeviceParameter' ? [[String(action.payload.paramId), action.payload.value]] : []
                )
            );
        }

        it("repeats the values the commit wrote, not each window's middle", async () => {
            await commitRecipeOnVocals('vocal-warm');
            const written = { 'eq-low-freq': 150, 'eq-low-gain': 2, 'eq-high-freq': 10000, 'eq-high-gain': -1 };
            rewriteCommittedWrites(written);
            addBackingVocals();

            await sendChatMessage('do the same to the BGV');

            expect(proposedCard()?.actions[0]).toMatchObject({ type: 'addDevice', payload: { trackId: 'track-bgv' } });
            expect(proposedWrites()).toEqual(written);
        });

        it('repeats an insert value the commit left to its added device, not the middle of its window', async () => {
            await commitRecipeOnVocals('vocal-tight');
            // A compressor starts with a 10 ms attack, inside the 5-12 ms window whose middle is 8.5 ms,
            // so a commit choosing 10 ms wrote nothing for it.
            const written = { 'comp-release': 70, 'comp-makeup': 4, 'eq-low-freq': 110, 'eq-low-gain': -2.5 };
            rewriteCommittedWrites({ ...written, 'comp-attack': null });
            addBackingVocals();

            await sendChatMessage('do the same to the BGV');

            expect(proposedCard()?.actions.filter((action) => action.type === 'addDevice')).toHaveLength(2);
            // The recipe's compressor step states Auto Makeup on, against an added compressor's off, so the
            // commit wrote the switch and the repeat carries that write too.
            expect(proposedWrites()).toEqual({ ...written, 'comp-auto-makeup': 1 });
        });

        it('refuses to repeat a recipe whose committed write left its window, naming it', async () => {
            await commitRecipeOnVocals('vocal-warm');
            rewriteCommittedWrites({ 'eq-low-freq': 400 });
            addBackingVocals();

            await expectAnsweredWithoutChange('do the same to the BGV', 'which the recipe');
        });

        it.each(['do the same to the Guitars', 'Guitars too', 'apply that recipe to the Guitars'])(
            '"%s" expands the committed recipe on Guitars, with devices of its own, asking the provider nothing',
            async (prompt) => {
                await commitRecipeOnVocals();
                const vocalsDeviceIds = getTrack('track-vocals').devices.map((device) => device.id);
                const expected = expandMixRecipe(
                    { recipeId: ROLE_LESS_RECIPE, targetId: 'track-guitars', role: null, values: [] },
                    getProjectContext(),
                    0
                );
                if (expected.status !== 'expanded') {
                    throw new Error(`Expected the recipe to expand on Guitars: ${expected.reason}`);
                }
                const calls = providerCallCount();

                await sendChatMessage(prompt);

                expect(providerCallCount()).toBe(calls);
                const card = proposedCard();
                expect(card?.approvalSnapshot.adoptedRecipes).toEqual([
                    {
                        recipeId: ROLE_LESS_RECIPE,
                        title: catalogRecipe(ROLE_LESS_RECIPE).title,
                        targetId: 'track-guitars',
                        presetVersion: catalogRecipe(ROLE_LESS_RECIPE).origin?.presetVersion,
                    },
                ]);
                expect(card?.actions.map((action) => action.type)).toEqual(
                    expected.commands.map((command) => command.operation)
                );
                expect(card?.actions[0]).toMatchObject({ type: 'addDevice', payload: { trackId: 'track-guitars' } });
                const payloads = JSON.stringify(card?.actions.map((action) => action.payload));
                expect(vocalsDeviceIds.filter((id) => payloads.includes(id))).toEqual([]);

                await expect(confirmPendingChatActions({ confirmationId: card?.id ?? '' })).resolves.toEqual({
                    status: 'executed',
                });
                expect(getTrack('track-guitars').devices.map((device) => device.type)).toEqual(
                    getTrack('track-vocals').devices.map((device) => device.type)
                );
                expect(getTrack('track-guitars').devices.map((device) => device.id)).not.toEqual(vocalsDeviceIds);
            }
        );

        it('asks when the named track is not in the project', async () => {
            await commitRecipeOnVocals();

            await expectAnsweredWithoutChange('do the same to the snare', 'not a list of this project');
        });

        it('refuses a frozen named track, naming it', async () => {
            await commitRecipeOnVocals();
            updateTrack('track-guitars', (track) => ({
                ...track,
                frozen: true,
                freezeState: { status: 'unfrozen' as const },
            }));

            await expectAnsweredWithoutChange('do the same to the Guitars', 'Guitars is frozen');
            expect(getTrack('track-guitars').devices).toEqual([]);
        });

        it('refuses a recipe whose roles the named track does not serve, with the expansion reason', async () => {
            await commitRecipeOnVocals('vocal-warm');

            await expectAnsweredWithoutChange('do the same to the Guitars', 'Guitars cannot take the recipe');
            expect(lastAssistantMessage()?.content).toContain('recipe "vocal-warm"');
        });

        it('refuses a committed recipe undone before the request', async () => {
            await commitRecipeOnVocals();
            await undo();
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('undone');

            await expectAnsweredWithoutChange('do the same to the Guitars', 'was undone');
        });

        it('refuses a preset recipe whose preset changed since the commit', async () => {
            await commitRecipeOnVocals();
            rewriteCommittedRecipes((recipes) =>
                recipes.map((recipe) => ({ ...recipe, presetVersion: 'preset-v1:an-earlier-version' }))
            );

            await expectAnsweredWithoutChange('do the same to the Guitars', 'has changed since that change');
        });

        it('refuses a recipe the catalogue no longer publishes', async () => {
            await commitRecipeOnVocals();
            rewriteCommittedRecipes((recipes) => recipes.map((recipe) => ({ ...recipe, recipeId: 'retired-recipe' })));

            await expectAnsweredWithoutChange('do the same to the Guitars', 'no longer in the recipe catalogue');
        });

        it('asks which recipe to repeat when the commit adopted several', async () => {
            await commitRecipeOnVocals();
            rewriteCommittedRecipes((recipes) => [...recipes, { ...recipes[0]!, recipeId: 'vocal-warm' }]);

            await expectAnsweredWithoutChange('do the same to the Guitars', 'Which recipe should be repeated');
        });

        it('refuses the recipe form when the last commit applied no recipe', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();

            await expectAnsweredWithoutChange('apply that recipe to the Guitars', 'applied no recipe');
            await expectAnsweredWithoutChange('use the same recipe on Bass', 'applied no recipe');
            expect(decibelsOf('track-guitars')).toBe(0);
        });
    });

    describe('continues a committed pan in the percent its control shows, from the committed pan', () => {
        /** Commits a pan of Vocals, through its card when the risk policy asks for one. */
        async function commitVocalsPan(pan: number): Promise<void> {
            scriptProvider([[{ name: 'setTrackPan', arguments: { trackId: 'track-vocals', pan } }]]);
            await sendChatMessage(`Pan Vocals ${String(Math.abs(pan))}% ${pan < 0 ? 'left' : 'right'}`);
            await confirmIfProposed();
            expect(getTrack('track-vocals').pan).toBe(pan);
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('standing');
        }

        it.each([
            ['another 10%', -20, -30],
            ['10 percent more', -20, -30],
            ['10% less', -20, -10],
            ['an extra 5%', 30, 35],
            ['20% less', 20, 0],
            ['20% less', -20, 0],
            ['10% more', 40, 50],
            ['another 10%', -40, -50],
        ])('"%s" after a committed pan of %s lands at %s', async (prompt, committedPan, landed) => {
            await commitVocalsPan(committedPan);
            // The musician moves the knob after the commit; the continuation reads the committed pan.
            await executeAppAction({
                type: 'setTrackPan',
                payload: { trackId: 'track-vocals', pan: 0, expectedPan: committedPan },
            });
            const calls = providerCallCount();

            await sendChatMessage(prompt);
            await confirmIfProposed();

            expect(providerCallCount()).toBe(calls);
            expect(getTrack('track-vocals').pan).toBe(landed);
        });

        it('lands a pan "less" brings back to the centre at positive zero, never negative zero', async () => {
            await commitVocalsPan(-20);

            const planned = planLastCommitContinuation({
                prompt: '20% less',
                context: getProjectContext(),
                thread: readChatThreadContext(),
            });

            expect(planned.status).toBe('actions');
            const [pan] = planned.status === 'actions' ? planned.actions : [];
            expect(pan?.type).toBe('setTrackPan');
            const payload: Record<string, unknown> = pan?.payload ?? {};
            expect(Object.is(payload.pan, 0)).toBe(true);
        });

        it('refuses a continuation past the pan limit, naming the room left, never clamping', async () => {
            await commitVocalsPan(-40);

            await expectAnsweredWithoutChange('15% more', 'past the pan limit of 50%');
            expect(lastAssistantMessage()?.content).toContain('10% of room left');
            expect(getTrack('track-vocals').pan).toBe(-40);
        });

        it('refuses "more" on a committed pan already at the limit', async () => {
            await commitVocalsPan(50);

            await expectAnsweredWithoutChange('another 5%', 'already at the pan limit of 50%');
        });

        it('refuses "less" that would cross the centre', async () => {
            await commitVocalsPan(-20);

            await expectAnsweredWithoutChange('30% less', 'would cross the centre');
        });

        it('asks which side for a committed centre pan', async () => {
            const current = trackStore.value!;
            trackStore.set({
                ...current,
                tracks: current.tracks.map((track) => (track.id === 'track-vocals' ? { ...track, pan: 20 } : track)),
            });
            scriptProvider([[{ name: 'setTrackPan', arguments: { trackId: 'track-vocals', pan: 0 } }]]);
            await sendChatMessage('Pan Vocals to the centre');
            await confirmIfProposed();
            expect(getTrack('track-vocals').pan).toBe(0);

            await expectAnsweredWithoutChange('10% more', 'Which side should it move to?');
        });

        it.each([
            ['a bit more', 'How much more, in percent?'],
            ['another 10 Hz', 'sets no value in Hz; its values are in percent (pan)'],
            ['another 2 dB', 'sets no level in decibels'],
        ])('"%s" on a committed pan asks or refuses', async (prompt, text) => {
            await commitVocalsPan(-20);

            await expectAnsweredWithoutChange(prompt, text);
        });

        it('continues only the pan of a commit that moved a level and a pan, for a figure in percent', async () => {
            scriptProvider([
                [VOCALS_DOWN_3_DB, { name: 'setTrackPan', arguments: { trackId: 'track-vocals', pan: -20 } }],
            ]);
            await commitThroughCard('Turn Vocals down 3 dB and pan Vocals 20% left');

            await sendChatMessage('another 10%');
            await confirmIfProposed();

            expect(getTrack('track-vocals').pan).toBe(-30);
            expect(decibelsOf('track-vocals')).toBe(-3);
        });
    });

    describe('continues a committed device parameter in its own unit, from the committed value', () => {
        const EQ = { id: 'device-eq', name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} };
        const CRUST = { id: 'device-crust', name: 'Crust', type: 'crust', bypassed: false, parameterValues: {} };

        /** Commits a parameter write on a Vocals device, rewritten from a committed level as the chat cannot state one. */
        async function commitVocalsParameter(device: typeof EQ, paramId: string, value: number): Promise<void> {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            rewriteCommittedAction({ type: 'setDeviceParameter', payload: { deviceId: device.id, paramId, value } });
            updateTrack('track-vocals', (track) => ({
                ...track,
                devices: [{ ...device, parameterValues: { [paramId]: value } }],
            }));
        }

        function parameterOf(deviceId: string, paramId: string): number | undefined {
            return getTrack('track-vocals').devices.find((device) => device.id === deviceId)?.parameterValues[paramId];
        }

        it.each([
            ['50 Hz more', 200, 250],
            ['make it 50 hz less than that', 200, 150],
            // Low Freq declares 20 Hz to 500 Hz, so a continuation landing exactly on either end stands.
            ['50 Hz more', 450, 500],
            ['50 Hz less', 70, 20],
        ])('"%s" after a committed Low Freq of %s Hz sets it to %s Hz', async (prompt, committedValue, landed) => {
            await commitVocalsParameter(EQ, 'eq-low-freq', committedValue);
            const calls = providerCallCount();

            await sendChatMessage(prompt);
            await confirmIfProposed();

            expect(providerCallCount()).toBe(calls);
            expect(parameterOf('device-eq', 'eq-low-freq')).toBe(landed);
        });

        it('continues a parameter declared in decibels by a decibel figure', async () => {
            await commitVocalsParameter(EQ, 'eq-low-gain', 2);

            await sendChatMessage('1.5 dB more');
            await confirmIfProposed();

            expect(parameterOf('device-eq', 'eq-low-gain')).toBe(3.5);
        });

        it.each([
            ['400 Hz more', 'outside its range of 20 Hz to 500 Hz'],
            ['another 50 Hz', 'Should it go up or down?'],
            ['50 ms more', 'sets no value in ms; its values are in Hz (Low Freq)'],
            ['a bit more', 'How much more, in Hz?'],
        ])('"%s" against a committed Low Freq of 200 Hz asks or refuses, never clamping', async (prompt, text) => {
            await commitVocalsParameter(EQ, 'eq-low-freq', 200);

            await expectAnsweredWithoutChange(prompt, text);
        });

        it('refuses a stepped parameter value its law cannot represent', async () => {
            await commitVocalsParameter(CRUST, 'oversampling', 4);

            await expectAnsweredWithoutChange('2x more', 'has no setting at 6 x');
        });

        it('refuses a continuation of a device removed since the commit', async () => {
            await commitVocalsParameter(EQ, 'eq-low-freq', 200);
            const current = trackStore.value!;
            trackStore.set({
                ...current,
                tracks: current.tracks.map((track) =>
                    track.id === 'track-vocals' ? { ...track, devices: [] } : track
                ),
            });

            await expectAnsweredWithoutChange('50 Hz more', 'no longer in the project');
        });
    });

    describe('reads the whole request in one closed grammar', () => {
        const undoRequest = { kind: 'undo' };
        const another = (figure: number) => ({ kind: 'continue', phrasing: 'another', comparative: 'more', figure });
        const vague = (comparative: string) => ({
            kind: 'continue',
            phrasing: 'comparative',
            comparative,
            figure: null,
        });

        it.each([
            ['actually undo that', undoRequest],
            ['and another 2 dB', another(2)],
            ['undo that, thank you', undoRequest],
            ['take it back', undoRequest],
            ['undo what you just did', undoRequest],
            ['revert the last edit', undoRequest],
            ['an extra 2 dB', another(2)],
            ['another 2 decibels', another(2)],
            ['a touch more', vague('more')],
            ['make it more', vague('more')],
            ['2 dB LESS', { kind: 'continue', phrasing: 'comparative', comparative: 'less', figure: 2 }],
            ['apply the same to the Guitars', { kind: 'retarget', form: 'same', targetText: 'the Guitars' }],
            ['the same for Bass', { kind: 'retarget', form: 'same', targetText: 'Bass' }],
            ['the same to Bass', { kind: 'retarget', form: 'same', targetText: 'Bass' }],
            ['Bass as well', { kind: 'retarget', form: 'too', targetText: 'Bass' }],
            ['  undo that', undoRequest],
            ['take it\tback', undoRequest],
            ['undo that?', { kind: 'none' }],
            ['undo your last change', undoRequest],
            ['slightly more', vague('more')],
            ['another 2', { kind: 'none' }],
            ['do the same to the Guitars please', { kind: 'retarget', form: 'same', targetText: 'the Guitars' }],
            ['another 10%', { kind: 'continue', phrasing: 'another', comparative: 'more', figure: 10, unit: '%' }],
            [
                '10 percent less',
                { kind: 'continue', phrasing: 'comparative', comparative: 'less', figure: 10, unit: '%' },
            ],
            ['apply that recipe to Keys', { kind: 'retarget', form: 'recipe', targetText: 'Keys' }],
            ['use the same recipe on the Bass', { kind: 'retarget', form: 'recipe', targetText: 'the Bass' }],
            ['another 2 Hz', { kind: 'none' }],
        ])('"%s"', (prompt, request) => {
            expect(readLastCommitRequest(prompt)).toEqual(request);
        });

        const retarget = (form: string, targetText: string) => ({ kind: 'retarget', form, targetText });

        it.each([
            ['do the same to Keys?', { kind: 'none' }],
            ['same for Keys?', { kind: 'none' }],
            ['apply that recipe to Keys?', { kind: 'none' }],
            ['Bass too?', { kind: 'none' }],
            ['undo that?', { kind: 'none' }],
            ['do the same to Keys.', retarget('same', 'Keys')],
            ['do the same to Keys!', retarget('same', 'Keys')],
            ['do the same to Keys :)', retarget('same', 'Keys :)')],
            ['Bass too :)', { kind: 'none' }],
            ['same to Keys', retarget('same', 'Keys')],
            ['same for Keys', retarget('same', 'Keys')],
            ['same to you', retarget('same', 'you')],
            ['Thanks, Bass too', retarget('too', 'Bass')],
            ['Thank you, Bass too', retarget('too', 'Bass')],
            ['Thanks too', retarget('too', 'Thanks')],
            ['Thanks and Bass too', retarget('too', 'Thanks and Bass')],
            ['Thanks Bass too', retarget('too', 'Thanks Bass')],
            ['Thanks, undo that', undoRequest],
            ['Bass too, thanks', retarget('too', 'Bass')],
        ])(
            '"%s" is read as its grammar form, with no question form and thanks opening only before a comma',
            (prompt, request) => {
                expect(readLastCommitRequest(prompt)).toEqual(request);
            }
        );

        it.each([
            ['another 20 Hz', { kind: 'continue', phrasing: 'another', comparative: 'more', figure: 20, unit: 'Hz' }],
            ['20hz less', { kind: 'continue', phrasing: 'comparative', comparative: 'less', figure: 20, unit: 'Hz' }],
            ['another 2 st', { kind: 'continue', phrasing: 'another', comparative: 'more', figure: 2, unit: 'st' }],
            ['another 2 sec', { kind: 'none' }],
        ])('"%s" in a unit a device parameter declares', (prompt, request) => {
            expect(readLastCommitRequest(prompt, ['Hz', 's', 'st'])).toEqual(request);
        });

        it('plans "another 2", which states no unit, as any request', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB], [MUTE_BASS]]);
            await commitVocalsDown3Db();
            const calls = providerCallCount();

            await sendChatMessage('another 2');

            expect(providerCallCount()).toBeGreaterThan(calls);
            expect(decibelsOf('track-vocals')).toBe(-3);
        });

        it('leaves a question about the last change to ordinary planning, never undoing it', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB], [MUTE_BASS]]);
            await commitVocalsDown3Db();
            const calls = providerCallCount();

            await sendChatMessage('undo that?');

            expect(providerCallCount()).toBeGreaterThan(calls);
            expect(decibelsOf('track-vocals')).toBe(-3);
            expect(undoHistoryStore.value?.future ?? []).toEqual([]);
        });
    });

    describe('compiles from the committed batch at its bounds', () => {
        it('refuses a committed batch the undo history stopped holding after the thread was read', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            const thread = readChatThreadContext();
            // A Ctrl+Z, a size cap or a cleared history between the thread read and the plan.
            clearUndoHistory();

            expect(
                planLastCommitContinuation({ prompt: 'another 2 dB', context: getProjectContext(), thread })
            ).toMatchObject({
                status: 'denied',
                reason: expect.stringContaining('no longer holds the last committed change as one group') as unknown,
            });
        });

        it('reads the revert group from the receipt of the commit, not the first receipt its run holds', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB], [MUTE_BASS]]);
            await commitVocalsDown3Db();
            const firstRunId = readChatThreadContext()?.lastCommit?.runId;
            await sendChatMessage('Mute Bass');
            expect(getTrack('track-bass').muted).toBe(true);
            const thread = readChatThreadContext();
            const commit = thread?.lastCommit;
            const committedGroupId = undoHistoryStore.value?.past.at(-1)?.groupId;
            expect(commit?.runId).not.toBe(firstRunId);
            // A run that commits several batches, as a schedule does, holds one receipt per batch and
            // may hold an earlier batch's receipt first: the scripted chat route commits one batch per
            // run, so the second run is given the first run's receipt ahead of its own.
            const state = agentRunStore.value!;
            const earlierReceipts = state.runs.find((run) => run.runId === firstRunId)?.receipts ?? [];
            expect(earlierReceipts).toHaveLength(1);
            agentRunStore.set({
                ...state,
                runs: state.runs.map((run) =>
                    run.runId === commit?.runId ? { ...run, receipts: [...earlierReceipts, ...run.receipts] } : run
                ),
            });

            expect(planLastCommitContinuation({ prompt: 'undo that', context: getProjectContext(), thread })).toEqual({
                status: 'revert',
                runId: commit?.runId,
                revertGroupId: committedGroupId,
            });
        });

        it('continues a committed level by a figure the float sum would miss, landing on the stated level', async () => {
            scriptProvider([[{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gainDb: 0.1 } }]]);
            await sendChatMessage('Set Vocals gain to 0.1 dB');
            expect(readChatThreadContext()?.lastCommit?.standing).toBe('standing');

            await sendChatMessage('0.2 dB more');

            expect(newestCommittedActions()).toEqual([
                {
                    type: 'setTrackGain',
                    payload: expect.objectContaining({ trackId: 'track-vocals', gainDb: 0.3 }) as unknown,
                },
            ]);
        });

        it('compiles a re-target of exactly one batch', async () => {
            const strings = Array.from({ length: MAX_LLM_ACTIONS_PER_BATCH }, (_, index) =>
                createTrack(`track-strings-${String(index + 1)}`, `Strings ${String(index + 1)}`)
            );
            for (const track of strings) {
                addTrack(track, 'audio');
            }
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            const calls = providerCallCount();

            await sendChatMessage(`do the same to ${strings.map((track) => track.name).join(', ')}`);

            expect(providerCallCount()).toBe(calls);
            expect(lastAssistantMessage()?.error).toBeUndefined();
            const [repeatId] = proposedIds();
            const repeat = pendingActionConfirmationStore.value?.confirmations.find(
                (confirmation) => confirmation.id === repeatId
            );
            expect(repeat?.actions.map((action) => [action.type, action.payload])).toEqual(
                strings.map((track) => ['setTrackGain', expect.objectContaining({ trackId: track.id, deltaDb: -3 })])
            );
        });

        it('refuses a continuation the action bridge rejects', async () => {
            scriptProvider([[{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gainDb: 6 } }]]);
            await sendChatMessage('Set Vocals gain to 6 dB');
            expect(decibelsOf('track-vocals')).toBe(6);

            await expectAnsweredWithoutChange('2 dB more', 'could not be compiled');
        });

        it('asks when a "the same" list names no track at all', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();

            await expectAnsweredWithoutChange('do the same to the', 'not a list of this project');
        });

        it('refuses a continuation of a committed send whose bus is gone, though its track stands', async () => {
            addTrack(createTrack('track-reverb', 'Reverb'), 'bus');
            scriptProvider([
                [{ name: 'addSend', arguments: { trackId: 'track-vocals', busId: 'track-reverb', levelDb: -12 } }],
            ]);
            await commitThroughCard('Send Vocals to Reverb at -12 dB');
            rewriteCommittedAction({
                type: 'setSend',
                payload: { trackId: 'track-vocals', busId: 'track-reverb', deltaDb: -3 },
            });
            const current = trackStore.value!;
            trackStore.set({ ...current, tracks: current.tracks.filter((track) => track.id !== 'track-reverb') });

            await expectAnsweredWithoutChange('another 2 dB', 'no longer in the project');
        });
    });

    describe('runs the undo only where the run may commit, and reports how it ended', () => {
        function newestRun(request: string) {
            return agentRunStore.value?.runs.findLast((run) => run.request === request);
        }

        it('refuses the undo under an analyze-only trust ceiling, though the mode applies changes', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();

            await sendChatMessage('undo that', { trustCeiling: 'analyze-only' });

            expect(lastAssistantMessage()?.content).toContain('Undoing the last committed change changes the project');
            expect(decibelsOf('track-vocals')).toBe(-3);
            expect(undoHistoryStore.value?.future ?? []).toEqual([]);
        });

        it('cancels the run when the user stops it before the undo runs', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            vi.spyOn(agentRunCancellation, 'bindAbortController').mockReturnValue(() => undefined);
            const settle = agentRunWorkLease.settle.bind(agentRunWorkLease);
            vi.spyOn(agentRunWorkLease, 'settle').mockImplementation((input) => {
                stopGenerating();
                return settle(input);
            });

            await sendChatMessage('undo that');

            expect(newestRun('undo that')?.phase).toBe('cancelled');
            expect(decibelsOf('track-vocals')).toBe(-3);
            expect(undoHistoryStore.value?.future ?? []).toEqual([]);
        });

        it('completes the run and lists what it undid when the user stops it while the undo writes', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            const label = undoHistoryStore.value?.past.at(-1)?.label ?? '';
            const groupId = undoHistoryStore.value?.past.at(-1)?.groupId ?? '';
            const { revertActionGroupAtomically } =
                await vi.importActual<typeof import('#/modules/Command/useCases')>('#/modules/Command/useCases');
            revertMocks.outcome = () => {
                stopGenerating();
                return revertActionGroupAtomically(groupId);
            };

            await sendChatMessage('undo that');

            expect(newestRun('undo that')?.phase).toBe('completed');
            expect(lastAssistantMessage()?.content).toBe(`Undid the last committed change:\n\n- ${label}`);
            expect(lastAssistantMessage()?.error).toBeUndefined();
            expect(decibelsOf('track-vocals')).toBe(0);
            expect(undoHistoryStore.value?.future.map((entry) => entry.groupId)).toEqual([groupId]);
            expect(aiActionHistoryStore.value?.groups.find((group) => group.groupId === groupId)?.reverted).toBe(true);
        });

        it('refuses the undo when the user undid the commit while it was being planned', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            const settle = agentRunWorkLease.settle.bind(agentRunWorkLease);
            vi.spyOn(agentRunWorkLease, 'settle').mockImplementation((input) => {
                void undo();
                return settle(input);
            });

            await sendChatMessage('undo that');

            expect(lastAssistantMessage()?.content).toContain(
                'Command not executed: The last committed change no longer stands'
            );
            expect(lastAssistantMessage()?.error).toContain('nothing was undone');
            expect(newestRun('undo that')?.phase).toBe('failed');
            expect(decibelsOf('track-vocals')).toBe(0);
            expect(undoHistoryStore.value?.future ?? []).toHaveLength(1);
        });

        it('records the refusal of an undo the user undid while it was planned as a conflict', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            const settle = agentRunWorkLease.settle.bind(agentRunWorkLease);
            vi.spyOn(agentRunWorkLease, 'settle').mockImplementation((input) => {
                void undo();
                return settle(input);
            });

            await sendChatMessage('undo that');

            expect(newestRun('undo that')?.errors.map((error) => error.category)).toEqual(['conflict']);
        });

        it('lists what it undid and the warning of a replay that committed with one', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            const label = undoHistoryStore.value?.past.at(-1)?.label ?? '';
            revertMocks.outcome = () => Promise.resolve({ status: 'reverted', warning: 'Effects are still settling' });

            await sendChatMessage('undo that');

            expect(newestRun('undo that')?.phase).toBe('completed');
            expect(lastAssistantMessage()?.content).toBe(
                `Undid the last committed change:\n\n- ${label}\n\nWarning: Effects are still settling`
            );
        });

        it('fails, never reporting an undo, when the group revert throws', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            revertMocks.outcome = () => Promise.reject(new Error('Grouped undo failed: The inverse write failed'));

            await sendChatMessage('undo that');

            expect(lastAssistantMessage()?.content).toBe('Failed to execute prompt command.');
            expect(lastAssistantMessage()?.error).toContain('Grouped undo failed: The inverse write failed');
            expect(newestRun('undo that')?.phase).toBe('failed');
            expect(decibelsOf('track-vocals')).toBe(-3);
            expect(undoHistoryStore.value?.future ?? []).toEqual([]);
        });

        it('completes the run and lists what it undid', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            const label = undoHistoryStore.value?.past.at(-1)?.label ?? '';
            expect(label).not.toBe('');

            await sendChatMessage('undo that');

            expect(newestRun('undo that')?.phase).toBe('completed');
            expect(lastAssistantMessage()?.content).toBe(`Undid the last committed change:\n\n- ${label}`);
        });

        it.each([
            ['create-branch', 'refuses', -3],
            ['apply-reversible', 'runs', 0],
        ] as const)('under the %s trust ceiling %s the undo', async (trustCeiling, _outcome, vocalsDb) => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();

            await sendChatMessage('undo that', { trustCeiling });

            expect(decibelsOf('track-vocals')).toBe(vocalsDb);
            expect(undoHistoryStore.value?.future ?? []).toHaveLength(vocalsDb === 0 ? 1 : 0);
        });

        it('records the undo as committed work and lists what it undid when the run is cancelled elsewhere after the undo wrote', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            const label = undoHistoryStore.value?.past.at(-1)?.label ?? '';
            const groupId = undoHistoryStore.value?.past.at(-1)?.groupId ?? '';
            const { revertActionGroupAtomically } =
                await vi.importActual<typeof import('#/modules/Command/useCases')>('#/modules/Command/useCases');
            revertMocks.outcome = async (options) => {
                const reverted = await revertActionGroupAtomically(groupId, options);
                await agentRunCancellation.cancel({
                    runId: newestRun('undo that')?.runId ?? '',
                    reason: 'user-requested',
                });
                return reverted;
            };

            await sendChatMessage('undo that');

            expect(newestRun('undo that')?.phase).toBe('partially-completed');
            expect(newestRun('undo that')?.committedWork).toHaveLength(1);
            expect(lastAssistantMessage()?.content).toBe(`Undid the last committed change:\n\n- ${label}`);
            expect(lastAssistantMessage()?.error).toBeUndefined();
            expect(decibelsOf('track-vocals')).toBe(0);
            expect(undoHistoryStore.value?.future.map((entry) => entry.groupId)).toEqual([groupId]);
            expect(aiActionHistoryStore.value?.groups.find((group) => group.groupId === groupId)?.reverted).toBe(true);
        });

        it('writes nothing and says so when the run is cancelled elsewhere before the undo writes', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            const groupId = undoHistoryStore.value?.past.at(-1)?.groupId ?? '';
            const { revertActionGroupAtomically } =
                await vi.importActual<typeof import('#/modules/Command/useCases')>('#/modules/Command/useCases');
            revertMocks.outcome = async (options) => {
                await agentRunCancellation.cancel({
                    runId: newestRun('undo that')?.runId ?? '',
                    reason: 'user-requested',
                });
                return revertActionGroupAtomically(groupId, options);
            };

            await sendChatMessage('undo that');

            expect(newestRun('undo that')?.phase).toBe('cancelled');
            expect(newestRun('undo that')?.committedWork).toEqual([]);
            expect(lastAssistantMessage()?.content).toBe(
                'Undo cancelled before it wrote anything. Nothing was undone.'
            );
            expect(decibelsOf('track-vocals')).toBe(-3);
            expect(undoHistoryStore.value?.past.map((entry) => entry.groupId)).toEqual([groupId]);
            expect(undoHistoryStore.value?.future ?? []).toEqual([]);
            expect(aiActionHistoryStore.value?.groups.find((group) => group.groupId === groupId)?.reverted).toBe(false);
        });

        it('keeps the undo request a command action in the chat', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();

            await sendChatMessage('undo that');

            const request = chatStore.value?.messages.findLast((message) => message.role === 'user');
            expect(request).toMatchObject({ content: 'undo that', isCommandAction: true });
        });

        /** A decision resume carrying no grant, as a resumed request the planner reads as an undo. */
        const DECISION_RESUME = {
            sourceRunId: 'source-run',
            decisionId: 'decision-1',
            selectedAlternativeId: 'vocals',
            selectedAlternative: { id: 'vocals', label: 'The Vocals', changesAuthority: false },
            proposalIdentity: 'proposal-1',
            capabilitySchemaIdentity: 'catalog-v1',
            revision: 'revision-1',
            scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
            grants: {
                allowedOperationPrefixes: [],
                create: false,
                delete: false,
                routing: false,
                tempo: false,
                master: false,
                file: false,
                audioUpload: false,
                remoteGeneration: false,
                autoCommit: false,
            },
            budgets: { limits: {}, consumed: {} },
        };

        it('undoes a planned revert on a decision resume, which plans no batch, and reports it done', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            const groupId = undoHistoryStore.value?.past.at(-1)?.groupId ?? '';
            const label = undoHistoryStore.value?.past.at(-1)?.label ?? '';

            await sendChatMessage('undo that', { resume: DECISION_RESUME });

            expect(decibelsOf('track-vocals')).toBe(0);
            expect(undoHistoryStore.value?.future.map((entry) => entry.groupId)).toEqual([groupId]);
            expect(newestRun('undo that')?.phase).toBe('completed');
            expect(newestRun('undo that')?.committedWork).toHaveLength(1);
            expect(lastAssistantMessage()?.content).toBe(`Undid the last committed change:\n\n- ${label}`);
            expect(lastAssistantMessage()?.error).toBeUndefined();
        });

        it.each([
            [
                'the user undid the commit while it was planned',
                () => {
                    const settle = agentRunWorkLease.settle.bind(agentRunWorkLease);
                    vi.spyOn(agentRunWorkLease, 'settle').mockImplementation((input) => {
                        void undo();
                        return settle(input);
                    });
                },
                'no longer stands',
            ],
            [
                'the group revert throws',
                () => {
                    revertMocks.outcome = () =>
                        Promise.reject(new Error('Grouped undo failed: The inverse write failed'));
                },
                'Grouped undo failed',
            ],
        ])('never reports a resumed undo as done when %s', async (_state, arrange, error) => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            arrange();
            const undoneBefore = (undoHistoryStore.value?.future ?? []).length;
            const pastBefore = undoHistoryStore.value?.past.map((entry) => entry.id);

            await sendChatMessage('undo that', { resume: DECISION_RESUME });

            expect(newestRun('undo that')?.phase).not.toBe('completed');
            expect(newestRun('undo that')?.committedWork ?? []).toEqual([]);
            expect(lastAssistantMessage()?.content).not.toContain('Undid');
            expect(lastAssistantMessage()?.error).toContain(error);
            if (error === 'Grouped undo failed') {
                expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual(pastBefore);
                expect(undoHistoryStore.value?.future ?? []).toHaveLength(undoneBefore);
            }
        });

        it('refuses a resumed undo under an analyze-only trust ceiling, changing nothing', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            const past = undoHistoryStore.value?.past.map((entry) => entry.id);

            await sendChatMessage('undo that', { resume: DECISION_RESUME, trustCeiling: 'analyze-only' });

            expect(newestRun('undo that')?.phase).not.toBe('completed');
            expect(lastAssistantMessage()?.content).not.toContain('Undid');
            expect(lastAssistantMessage()?.content).toContain('Undoing the last committed change changes the project');
            expect(decibelsOf('track-vocals')).toBe(-3);
            expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual(past);
            expect(undoHistoryStore.value?.future ?? []).toEqual([]);
        });

        const PAUSED_SOURCE_RUN = 'paused-source-run';

        /** A paused run holding a pending decision whose request the planner reads as an undo. */
        function seedPausedDecisionRun(mode: 'apply' | 'plan'): void {
            const { scope, grants, budgets } = DECISION_RESUME;
            const revision = captureProjectRevision();
            agentRunLifecycle.create({
                runId: PAUSED_SOURCE_RUN,
                request: 'undo that',
                mode,
                createdRevision: revision,
                scope,
                grants,
                budgets,
            });
            agentRunLifecycle.recordDecision({
                runId: PAUSED_SOURCE_RUN,
                decision: {
                    decisionId: DECISION_RESUME.decisionId,
                    capabilitySchemaIdentity: getPlanningProviderSchemaContract().identity,
                    proposalIdentity: DECISION_RESUME.proposalIdentity,
                    budgets,
                    revision,
                    scope,
                    grants,
                    alternatives: [DECISION_RESUME.selectedAlternative],
                    reason: 'Choose the bounded interpretation.',
                    selectedAlternativeId: null,
                    resumeAttemptId: null,
                },
            });
            agentRunLifecycle.requireManualResume({
                runId: PAUSED_SOURCE_RUN,
                reason: 'Choose the bounded interpretation.',
                workIds: [],
            });
        }

        async function resumePausedDecision() {
            flushAutomergeStorageWrites();
            scriptState.requestTurn = 0;
            chatPlanning.last = null;
            return resumeAgentRunDecision({ runId: PAUSED_SOURCE_RUN, alternativeId: 'vocals' });
        }

        function sourceDecision() {
            const decision = agentRunLifecycle.get(PAUSED_SOURCE_RUN)?.decision;
            return {
                selectedAlternativeId: decision?.selectedAlternativeId,
                resumeAttemptId: decision?.resumeAttemptId,
            };
        }

        it('reports a resumed undo that wrote as accepted and selects the decision alternative', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            seedPausedDecisionRun('apply');

            const result = await resumePausedDecision();

            expect(result).toMatchObject({
                status: 'resumed',
                sourceRunId: PAUSED_SOURCE_RUN,
                decisionId: DECISION_RESUME.decisionId,
                selectedAlternativeId: 'vocals',
            });
            expect(sourceDecision()).toEqual({ selectedAlternativeId: 'vocals', resumeAttemptId: null });
            expect(decibelsOf('track-vocals')).toBe(0);
        });

        it.each([
            [
                'the user undid the commit while it was planned',
                'apply' as const,
                (): void => {
                    const settle = agentRunWorkLease.settle.bind(agentRunWorkLease);
                    vi.spyOn(agentRunWorkLease, 'settle').mockImplementation((input) => {
                        void undo();
                        return settle(input);
                    });
                },
                0,
            ],
            [
                'the group revert throws',
                'apply' as const,
                (): void => {
                    revertMocks.outcome = () =>
                        Promise.reject(new Error('Grouped undo failed: The inverse write failed'));
                },
                -3,
            ],
            ['the run mode may not commit', 'plan' as const, (): void => undefined, -3],
        ])(
            'reports a resumed undo as rejected and releases the claim when %s',
            async (_state, mode, arrange, level) => {
                scriptProvider([[VOCALS_DOWN_3_DB]]);
                await commitVocalsDown3Db();
                seedPausedDecisionRun(mode);
                arrange();

                const result = await resumePausedDecision();

                expect(result).toEqual({
                    status: 'rejected',
                    reason: 'The replacement planning attempt was not admitted.',
                });
                expect(sourceDecision()).toEqual({ selectedAlternativeId: null, resumeAttemptId: null });
                expect(decibelsOf('track-vocals')).toBe(level);
            }
        );

        it('keeps a landed resumed undo truthful when its source run is cancelled before the decision is selected', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            seedPausedDecisionRun('apply');
            const record = agentRunLifecycle.recordCommittedWork.bind(agentRunLifecycle);
            vi.spyOn(agentRunLifecycle, 'recordCommittedWork').mockImplementation((input) => {
                const recorded = record(input);
                agentRunLifecycle.cancel({ runId: PAUSED_SOURCE_RUN, reason: 'Cancelled while the undo ran.' });
                return recorded;
            });

            const result = await resumePausedDecision();

            const replacement = agentRunStore.value?.runs.findLast(
                (run) => run.request === 'undo that' && run.runId !== PAUSED_SOURCE_RUN
            );
            expect(result).toEqual({
                status: 'rejected',
                reason: 'The replacement planning attempt was not admitted.',
            });
            expect(decibelsOf('track-vocals')).toBe(0);
            expect(replacement?.committedWork).toHaveLength(1);
            expect(lastAssistantMessage()?.content).toMatch(/^Undid the last committed change/u);
            expect(lastAssistantMessage()?.error).toBeUndefined();
        });

        it('lists every command of an undone confirmed batch', async () => {
            scriptProvider([[{ name: 'setTrackGain', arguments: { trackId: 'track-keys', deltaDb: -2 } }, MUTE_BASS]]);
            await commitThroughCard('Turn Keys down 2 dB and mute Bass');
            const groupId = undoHistoryStore.value?.past.at(-1)?.groupId;
            const labels =
                aiActionHistoryStore.value?.groups
                    .find((group) => group.groupId === groupId)
                    ?.actions.map((action) => action.label) ?? [];
            expect(labels).toHaveLength(2);

            await sendChatMessage('undo that');

            expect(lastAssistantMessage()?.content).toBe(
                `Undid the last committed change:\n\n${labels.map((label) => `- ${label}`).join('\n')}`
            );
        });

        it('lists the commands of the newer of two committed changes it undoes', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB], [MUTE_BASS]]);
            await commitVocalsDown3Db();
            const vocalsLabel = undoHistoryStore.value?.past.at(-1)?.label ?? '';
            await sendChatMessage('Mute Bass');
            expect(getTrack('track-bass').muted).toBe(true);
            const muteLabel = undoHistoryStore.value?.past.at(-1)?.label ?? '';
            expect(muteLabel).not.toBe(vocalsLabel);

            await sendChatMessage('undo that');

            expect(lastAssistantMessage()?.content).toBe(`Undid the last committed change:\n\n- ${muteLabel}`);
            expect(getTrack('track-bass').muted).toBe(false);
            expect(decibelsOf('track-vocals')).toBe(-3);
        });

        it('names the conflict of an undo the project refuses', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            revertMocks.outcome = () =>
                Promise.resolve({ status: 'refused', reason: 'conflict', detail: 'Vocals moved since the change' });

            await sendChatMessage('undo that');

            expect(lastAssistantMessage()?.error).toContain('(Vocals moved since the change)');
            expect(decibelsOf('track-vocals')).toBe(-3);
        });

        it('keeps a denied continuation denied when the planner returns it', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();

            const planned = await parsePromptToActions({
                prompt: 'make it 0 dB more',
                context: getProjectContext(),
                thread: readChatThreadContext(),
            });

            expect(planned.planningOutcome).toEqual({
                kind: 'denied',
                reason: 'A 0 dB change leaves every committed level where it is.',
            });
        });

        it('keeps a decibel level continuation a literal request that states no goal', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();

            const planned = await parsePromptToActions({
                prompt: 'another 2 dB',
                context: getProjectContext(),
                thread: readChatThreadContext(),
            });

            const state = JSON.parse(planned.metricGoalState ?? 'null') as {
                authorities: { origin: string; kind: string; goals: unknown[] }[];
            };
            expect(state.authorities).toMatchObject([
                { origin: 'complete-literal-parser', kind: 'literal', goals: [] },
            ]);
        });
    });

    describe('undoes only a group the undo and AI histories hold applied whole', () => {
        async function commitTwoCommands(): Promise<string> {
            scriptProvider([[VOCALS_DOWN_3_DB, MUTE_BASS]]);
            await commitThroughCard('Turn Vocals down 3 dB and mute Bass');
            return undoHistoryStore.value?.past.at(-1)?.groupId ?? '';
        }

        it('refuses a group the undo history holds nowhere', async () => {
            const groupId = await commitTwoCommands();
            clearUndoHistory();

            await expect(revertThreadCommit(groupId)).resolves.toMatchObject({ status: 'refused' });
            expect(decibelsOf('track-vocals')).toBe(-3);
            expect(getTrack('track-bass').muted).toBe(true);
        });

        it('refuses a group the undo history holds partly undone', async () => {
            const groupId = await commitTwoCommands();
            const history = undoHistoryStore.value!;
            const newest = history.past.at(-1)!;
            undoHistoryStore.set({ ...history, past: history.past.slice(0, -1), future: [newest, ...history.future] });

            await expect(revertThreadCommit(groupId)).resolves.toMatchObject({
                status: 'refused',
                reason: expect.stringContaining('no longer stands') as unknown,
            });
            expect(decibelsOf('track-vocals')).toBe(-3);
            expect(getTrack('track-bass').muted).toBe(true);
        });

        it('refuses a group the AI history holds only as a runtime group', async () => {
            const groupId = await commitTwoCommands();
            const ai = aiActionHistoryStore.value!;
            aiActionHistoryStore.set({
                ...ai,
                groups: ai.groups.map((group) =>
                    group.groupId === groupId ? { ...group, executionKind: 'runtime' as const } : group
                ),
            });

            await expect(revertThreadCommit(groupId)).resolves.toMatchObject({
                status: 'refused',
                reason: expect.stringContaining('AI history no longer holds') as unknown,
            });
            expect(decibelsOf('track-vocals')).toBe(-3);
            expect(undoHistoryStore.value?.future ?? []).toEqual([]);
        });
    });

    describe('reads the last commit only from the chat, before the fast paths', () => {
        it('plans "undo that" from the Prompt Bar as any request, leaving the chat commit applied', async () => {
            scriptProvider([[VOCALS_DOWN_3_DB], [MUTE_BASS]]);
            await commitVocalsDown3Db();
            const calls = providerCallCount();

            scriptState.requestTurn = 0;
            await submitAdmittedPromptRequest({ prompt: 'undo that', source: 'prompt-bar' });

            expect(providerCallCount()).toBeGreaterThan(calls);
            expect(decibelsOf('track-vocals')).toBe(-3);
            expect(undoHistoryStore.value?.future ?? []).toEqual([]);
        });

        // A list that is an action word alone gives that action nothing to act on, so it reads only as
        // the track of that name: "mute too" re-targets the Mute track, while "mute Bass too" is a mute.
        it('re-targets a too list a parameterized fast path would read as a mute of another track', async () => {
            addTrack(createTrack('track-mute', 'Mute'), 'audio');
            addTrack(createTrack('track-too', 'Too'), 'audio');
            scriptProvider([[VOCALS_DOWN_3_DB]]);
            await commitVocalsDown3Db();
            const calls = providerCallCount();

            await sendChatMessage('mute too');

            expect(providerCallCount()).toBe(calls);
            expect(newestCommittedActions()).toEqual([
                {
                    type: 'setTrackGain',
                    payload: expect.objectContaining({ trackId: 'track-mute', deltaDb: -3 }) as unknown,
                },
            ]);
            expect(getTrack('track-too').muted).toBe(false);
        });
    });
    describe.each(['setup', 'body', 'cleanup'] as const)('fixture deadline ownership: %s', (phase) => {
        beforeAll(() => {
            let release = () => {};
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            fixtureControl = { phase, gate, release, snapshot: null, observed: null, events: [] };
        });
        afterAll(async () => {
            fixtureControl?.release();
            await fixtureLifetime.drain();
            fixtureControl = null;
        });
        beforeEach((context) => {
            if (context.task.name !== 'held owner' || phase !== 'setup') {
                return undefined;
            }
            return fixtureLifetime.track(async () => {
                scriptProvider([[VOCALS_DOWN_3_DB]]);
                await commitVocalsDown3Db();
                await holdFixtureControl('setup');
            });
        });
        it.fails(
            'held owner',
            async () => {
                if (phase === 'setup') {
                    return;
                }
                await fixtureLifetime.track(async () => {
                    scriptProvider([[VOCALS_DOWN_3_DB]]);
                    await commitVocalsDown3Db();
                    await holdFixtureControl('body');
                });
            },
            1000
        );
        it.fails('blocked successor', () => {});
        it('keeps the successor out until the owner and cleanup settle', async () => {
            const control = fixtureControl;
            expect(control).not.toBeNull();
            if (!control) {
                throw new Error('Missing fixture control');
            }
            expect(control.observed).toEqual({
                sameTracks: true,
                sameDocument: true,
                sameCalls: true,
                error: expect.stringContaining('Hook timed out'),
                absentAfterCleanup: true,
            });
            expect(control.events).toEqual([
                `${phase} held`,
                'successor teardown',
                `${phase} settled`,
                'owner cleanup settled',
            ]);
        });
    });
});
