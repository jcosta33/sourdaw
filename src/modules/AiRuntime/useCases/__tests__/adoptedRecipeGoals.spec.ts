import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { removeTrackStrip } from '#/modules/AudioEngine/useCases';
import { captureProjectIdentity, captureProjectRevision } from '#/modules/CrdtDocument/useCases';

import {
    VOCAL_ID,
    proposedCards,
    renderTrack,
    resetVibeRunFixture,
    sendChatMessage,
    tearDownVibeRunFixture,
    type RenderInput,
} from '../../__tests__/vibeRunWorkflowFixture';
import { type ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import { readAgentRunState } from '../../stores/agentRunStore';
import { appendChatMessage, chatStore } from '../../stores/chatStore';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { proposeAnswerSuggestion } from '../aiPanelActions/proposeAnswerSuggestion';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { getAgentApprovalView } from '../getAgentApprovalView';
import { type MetricGoalState } from '../metricGoalContractTypes';
import { metricGoalStateCodec } from '../metricGoalStateCodec';

import { landProjectEdit } from './landProjectEdit';

registerDeviceEnginePorts();
registerSupportingServicePorts();

/**
 * AC-003 of #4372: a whole-project request plans a measured run of recipe batches behind its brief.
 * The brief is confirmed first; each batch is then grounded at the revision the batch before it left,
 * previewed and measured, and approved on its own, and the run stops cleanly on a reject or a refusal.
 */
const runtimeMocks = vi.hoisted(() => ({ backend: { value: 'cloud' } }));

vi.mock('../llmOrchestration/backendResolution/getBackendChain', () => ({
    getBackendChain: () => [runtimeMocks.backend.value],
}));

vi.mock('../llmOrchestration/backendResolution/helpers', () => ({
    resolveBackend: () => runtimeMocks.backend.value,
}));

vi.mock('../../repositories/webLlm/isWebLlmLoaded', () => ({
    isWebLlmLoaded: () => true,
}));

vi.mock('../../repositories/cloudLlm/getCloudProviderInfo', () => ({
    getCloudProviderInfo: () => ({ provider: 'openai', model: 'hosted-model', baseUrl: 'https://api.openai.com/v1' }),
}));

vi.mock('../llmOrchestration/inference', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../llmOrchestration/inference')>()),
    generateToolPlanningOutcome: vi.fn(async () => {
        throw new Error('Unscripted provider planning request.');
    }),
}));

// A committed batch builds a live strip and its EQ filters on this context, whose stubbed params
// carry no schedulable timeline, so only the per-parameter write to a live node is stubbed below.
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

const audio = vi.hoisted(() => ({
    renderTrackSubgraphOffline: vi.fn(),
    renderOffline: vi.fn(),
    renderOfflineInput: vi.fn(),
    updateDeviceParam: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    ...audio,
}));

const store = vi.hoisted(() => ({ refuseCards: false }));
vi.mock('../../stores/pendingActionConfirmationStore', async (importOriginal) => {
    const original = await importOriginal<typeof import('../../stores/pendingActionConfirmationStore')>();
    return {
        ...original,
        proposePendingActionConfirmation: (input: Parameters<typeof original.proposePendingActionConfirmation>[0]) =>
            store.refuseCards ? null : original.proposePendingActionConfirmation(input),
    };
});

const BGV_ID = 'track-bgv';
const PRESET_RECIPE = 'preset:fx-eq-high-cut:warm';

beforeEach(() => {
    resetVibeRunFixture(audio, runtimeMocks.backend);
});

afterEach(() => {
    store.refuseCards = false;
    // The engine keeps live strips for the process, so a bus one case committed on would break the next.
    for (const trackId of ['bus-a', 'bus-b', 'bus-empty', BGV_ID]) {
        removeTrackStrip(trackId);
    }
    tearDownVibeRunFixture();
});

function suggest(recipeId: string, targetId = VOCAL_ID, recipeRole = 'vocal') {
    const messageId = `answer-${recipeId}-${targetId}`;
    appendChatMessage({
        id: messageId,
        role: 'assistant',
        content: 'An answer offering one recipe.',
        timestamp: Date.now(),
        projectId: captureProjectIdentity(),
        projectRevision: captureProjectRevision(),
        answerSuggestion: {
            recipeId,
            recipeTitle: recipeId,
            targetId,
            targetName: targetId,
            recipeRole,
            roleSource: 'argument',
        },
    });
    return proposeAnswerSuggestion(messageId);
}

const RECEIPT_BOUND = 1024;

function paddingReceipt(index: number): ApplicationToolReceipt {
    return {
        schema: 'sourdaw.application-tool-receipt',
        schemaVersion: 1,
        callId: `padding-${String(index)}`,
        toolName: 'analysis.measure',
        turn: 0,
        origin: 'application-verification',
        revision: 'revision-1',
        status: 'success',
        data: {},
        summary: 'Measured preview.',
        warnings: [],
        error: null,
    };
}

/** Fills to its receipt bound the plan of the run whose adopted proposal is being measured. */
function fillMeasuringRunPlanReceipts(): string {
    const runId = chatStore.value?.messages.find((message) => message.stoppableRunId !== undefined)?.stoppableRunId;
    const run = runId === undefined ? undefined : agentRunLifecycle.get(runId);
    if (runId === undefined || run?.plan === null || run?.plan === undefined) {
        throw new Error('Expected the measuring run to hold a plan.');
    }
    const kept = run.plan.applicationToolReceipts ?? [];
    agentRunLifecycle.recordApplicationToolEvidence({
        runId,
        summary: run.plan.summary,
        applicationToolReceipts: [
            ...kept,
            ...Array.from({ length: RECEIPT_BOUND - kept.length }, (_, index) => paddingReceipt(index)),
        ],
        revision: run.revisions.planned ?? 'revision-1',
        scope: run.scope,
        grants: run.grants,
        budgets: run.budgets,
    });
    return runId;
}

function onlyCard() {
    const cards = proposedCards();
    if (cards.length !== 1 || cards[0] === undefined) {
        throw new TypeError(`Expected one proposed card, found ${String(cards.length)}`);
    }
    return cards[0];
}

function verificationReceiptCount(runId: string): number {
    const receipts = agentRunLifecycle.get(runId)?.plan?.applicationToolReceipts ?? [];
    return receipts.filter((receipt) => receipt.origin === 'application-verification').length;
}

function goalState(card: ReturnType<typeof onlyCard>): MetricGoalState {
    const state = metricGoalStateCodec(card.approvalSnapshot.metricGoalState);
    if (state === null) {
        throw new TypeError('Expected the card to carry a readable metric goal state');
    }
    return state;
}

function addBackingVocals(): void {
    landProjectEdit(() => {
        const state = trackStore.value;
        if (state === null) {
            throw new TypeError('Expected project tracks');
        }
        const bgv = createTrack({ id: BGV_ID, name: 'BGV', kind: 'audio' });
        const vocal = state.tracks.find((track) => track.id === VOCAL_ID);
        trackStore.set({
            ...state,
            tracks: [
                ...state.tracks,
                {
                    ...bgv,
                    clips: (vocal?.clips ?? []).map((clip) => ({ ...clip, id: `${BGV_ID}-clip`, trackId: BGV_ID })),
                },
            ],
        });
    });
}

function routeSourcesToBuses(): void {
    landProjectEdit(() => {
        const state = trackStore.value;
        if (state === null) {
            throw new TypeError('Expected project tracks');
        }
        const bus = (id: string, name: string) => createTrack({ id, name, kind: 'bus' });
        const busOutputs = new Map([
            [VOCAL_ID, 'bus-a'],
            ['track-bass', 'bus-b'],
        ]);
        trackStore.set({
            ...state,
            tracks: [
                ...state.tracks.map((track) => {
                    const outputId = busOutputs.get(track.id);
                    return outputId === undefined ? track : { ...track, outputId };
                }),
                bus('bus-a', 'Bus A'),
                bus('bus-b', 'Bus B'),
                bus('bus-empty', 'Empty Bus'),
            ],
        });
    });
}

type Track = ReturnType<typeof createTrack>;

/** Re-routes after the first commit so bus-b is fed only by what `rewire` builds: bass no longer outputs to it. */
function rewireBusB(rewire: (tracks: readonly Track[]) => Track[]): void {
    landProjectEdit(() => {
        const state = trackStore.value;
        if (state === null) {
            throw new TypeError('Expected project tracks');
        }
        trackStore.set({
            ...state,
            tracks: rewire(
                state.tracks.map((track) => {
                    if (track.id !== 'track-bass') {
                        return track;
                    }
                    return { ...track, outputId: 'master' };
                })
            ),
        });
    });
}

async function repeatBusRecipeOnBusB(): Promise<void> {
    await suggest('bus-warm', 'bus-a', 'bus');
    await expect(confirmPendingChatActions({ confirmationId: onlyCard().id })).resolves.toEqual({
        status: 'executed',
    });
}

function expectBusBGoalsKeptPendingMeasurement(): void {
    const card = onlyCard();
    const state = goalState(card);
    const [authority] = state.authorities;
    expect(authority).toMatchObject({ origin: 'last-commit-recipe', kind: 'perceptual' });
    expect(authority?.goals.map((goal) => goal.targetIds)).toEqual([['bus-b'], ['bus-b']]);
    expect(state.proofs.length).toBeGreaterThan(0);
    expect(getAgentApprovalView({ confirmationId: card.id })?.metricGoals.status).toBe('verified');
}

/** A renderer that moves every figure the way the recipe says it must not: the shelves act inverted. */
function renderAgainstRecipe(input: RenderInput): AudioBuffer {
    const track = input.renderTracks.find((candidate) => candidate.id === input.targetTrackId);
    if (track === undefined) {
        throw new Error('The render target is absent.');
    }
    return renderTrack({
        ...input,
        renderTracks: input.renderTracks.map((candidate) => ({
            ...candidate,
            devices: candidate.devices.map((device) => ({
                ...device,
                parameterValues: Object.fromEntries(
                    Object.entries(device.parameterValues).map(([id, value]) => [
                        id,
                        id.endsWith('-gain') ? -value : value,
                    ])
                ),
            })),
        })),
    });
}

describe("an adopted recipe proposal is verified against the recipe's own expectations (AC-004 of #4369)", () => {
    it("freezes an authored recipe suggestion's expectations as goals and verifies the measured preview", async () => {
        await expect(suggest('vocal-warm')).resolves.toBe('requested');

        const card = onlyCard();
        const state = goalState(card);
        const [authority] = state.authorities;
        expect(authority).toMatchObject({ origin: 'answer-suggestion', kind: 'perceptual' });
        expect(authority?.goals.map((goal) => goal.source)).toEqual([
            expect.objectContaining({ kind: 'recipe', recipeId: 'vocal-warm', expectationIndex: 0 }),
            expect.objectContaining({ kind: 'recipe', recipeId: 'vocal-warm', expectationIndex: 1 }),
        ]);
        expect(state.binding).toMatchObject({ revision: card.projectRevision });
        expect(state.proofs.length).toBeGreaterThan(0);
        expect(audio.renderTrackSubgraphOffline).toHaveBeenCalled();
        const view = getAgentApprovalView({ confirmationId: card.id });
        expect(view?.metricGoals.status).toBe('verified');
        expect(view?.canConfirm).toBe(true);
    });

    it('puts the preview receipts on the run plan beside the card that cites them', async () => {
        await suggest('vocal-warm');

        const card = onlyCard();
        expect(verificationReceiptCount(card.runId)).toBeGreaterThan(0);
    });

    // Red when the preview's receipts reach the run's plan before the store accepts the card, or when a
    // refused card is still reported as pending.
    it('writes no receipts to the run plan and leaves no pending card when the store refuses the card', async () => {
        store.refuseCards = true;

        await suggest('vocal-warm');

        expect(proposedCards()).toEqual([]);
        const run = readAgentRunState().runs.at(-1);
        expect(run).toBeDefined();
        expect(verificationReceiptCount(run?.runId ?? '')).toBe(0);
        expect(chatStore.value?.messages.at(-1)?.pendingActionConfirmationStatus).toBe('failed');
    });

    it('shows the card with Confirm blocked when the measured preview moves against the recipe', async () => {
        audio.renderTrackSubgraphOffline.mockImplementation(async (input: RenderInput) => renderAgainstRecipe(input));

        await suggest('vocal-warm');

        const card = onlyCard();
        const view = getAgentApprovalView({ confirmationId: card.id });
        expect(view?.metricGoals.status).toBe('blocked');
        expect(view?.metricGoals.failure).toBe('out-of-tolerance');
        expect(view?.canConfirm).toBe(false);
    });

    it('shows the card with Confirm blocked when the preview cannot be measured', async () => {
        audio.renderTrackSubgraphOffline.mockImplementation(async () => {
            throw new Error('The renderer is unavailable.');
        });

        await suggest('vocal-warm');

        const view = getAgentApprovalView({ confirmationId: onlyCard().id });
        expect(view?.metricGoals.status).toBe('blocked');
        expect(view?.canConfirm).toBe(false);
    });

    it('refuses the request with the plan-bound reason, persisting no card, when the plan cannot hold the preview', async () => {
        let measuredRunId = '';
        audio.renderTrackSubgraphOffline.mockImplementation(async (input: RenderInput) => {
            measuredRunId = fillMeasuringRunPlanReceipts();
            return renderTrack(input);
        });

        await expect(suggest('vocal-warm')).resolves.toBe('requested');

        expect(proposedCards()).toEqual([]);
        const messages = chatStore.value?.messages ?? [];
        const reason = `the run's plan cannot hold more than ${String(RECEIPT_BOUND)} entries in applicationToolReceipts`;
        expect(messages.find((message) => message.content.startsWith('Command not executed'))).toMatchObject({
            content: `Command not executed: ${reason}`,
            error: reason,
        });
        expect(messages.filter((message) => message.stoppableRunId !== undefined)).toEqual([]);
        const run = agentRunLifecycle.get(measuredRunId);
        expect(run?.phase).toBe('failed');
        expect(run?.errors.map((error) => error.category)).toEqual(['conflict']);
        expect(run?.batches.map((batch) => batch.status)).toEqual(['failed']);
    });

    it('cancels the request, persisting no card, when the run is stopped while the adopted proposal is measured', async () => {
        audio.renderTrackSubgraphOffline.mockImplementation(async (input: RenderInput) => {
            const runId = chatStore.value?.messages.find(
                (message) => message.stoppableRunId !== undefined
            )?.stoppableRunId;
            if (runId === undefined) {
                throw new Error('Expected the measuring run to be stoppable.');
            }
            agentRunLifecycle.cancel({ runId, reason: 'Stopped by the user.' });
            return renderTrack(input);
        });

        await expect(suggest('vocal-warm')).resolves.toBe('requested');

        expect(proposedCards()).toEqual([]);
        const messages = chatStore.value?.messages ?? [];
        expect(messages.find((message) => message.content === 'Cancelled preparation of the proposal.')).toMatchObject({
            pendingActionConfirmationStatus: 'cancelled',
        });
        expect(messages.filter((message) => message.stoppableRunId !== undefined)).toEqual([]);
    });

    it("freezes the same goals when the last commit's recipe is repeated on another track", async () => {
        addBackingVocals();
        await suggest('vocal-warm');
        await expect(confirmPendingChatActions({ confirmationId: onlyCard().id })).resolves.toEqual({
            status: 'executed',
        });

        await sendChatMessage('do the same to the BGV');

        const card = onlyCard();
        const state = goalState(card);
        const [authority] = state.authorities;
        expect(authority).toMatchObject({ origin: 'last-commit-recipe', kind: 'perceptual' });
        expect(authority?.goals.map((goal) => [goal.targetIds, goal.source.kind])).toEqual([
            [[BGV_ID], 'recipe'],
            [[BGV_ID], 'recipe'],
        ]);
        expect(state.proofs.length).toBeGreaterThan(0);
        expect(getAgentApprovalView({ confirmationId: card.id })?.metricGoals.status).toBe('verified');
    });

    it('keeps a preset-only adopted batch literal, with no goals and nothing measured', async () => {
        await suggest(PRESET_RECIPE);

        const card = onlyCard();
        const [authority] = goalState(card).authorities;
        expect(authority).toMatchObject({ origin: 'answer-suggestion', kind: 'literal', goals: [] });
        expect(audio.renderTrackSubgraphOffline).not.toHaveBeenCalled();
        expect(getAgentApprovalView({ confirmationId: card.id })?.metricGoals.status).toBe('not-required');
    });
    it("repeats the last commit's authored bus recipe on another bus with goals on that bus and a measured preview", async () => {
        routeSourcesToBuses();
        await suggest('bus-warm', 'bus-a', 'bus');
        await expect(confirmPendingChatActions({ confirmationId: onlyCard().id })).resolves.toEqual({
            status: 'executed',
        });

        await sendChatMessage('do the same to the Bus B');

        const card = onlyCard();
        const state = goalState(card);
        const [authority] = state.authorities;
        expect(authority).toMatchObject({ origin: 'last-commit-recipe', kind: 'perceptual' });
        expect(authority?.goals.map((goal) => goal.targetIds)).toEqual([['bus-b'], ['bus-b']]);
        expect(state.proofs.length).toBeGreaterThan(0);
        expect(getAgentApprovalView({ confirmationId: card.id })?.metricGoals.status).toBe('verified');
    });

    it('gives no goals to an adopted recipe on an audio track with no clips while other tracks hold clips', async () => {
        landProjectEdit(() => {
            const state = trackStore.value;
            if (state === null) {
                throw new TypeError('Expected project tracks');
            }
            trackStore.set({
                ...state,
                tracks: [...state.tracks, createTrack({ id: BGV_ID, name: 'BGV', kind: 'audio' })],
            });
        });

        await suggest('vocal-warm', BGV_ID);

        const [authority] = goalState(onlyCard()).authorities;
        expect(authority).toMatchObject({ origin: 'answer-suggestion', kind: 'literal', goals: [] });
        expect(audio.renderTrackSubgraphOffline).not.toHaveBeenCalled();
    });
    it('keeps the goals of an audible bus recipe and drops only those of a bus no audible track feeds in one batch', async () => {
        routeSourcesToBuses();
        await suggest('bus-warm', 'bus-a', 'bus');
        await expect(confirmPendingChatActions({ confirmationId: onlyCard().id })).resolves.toEqual({
            status: 'executed',
        });

        await sendChatMessage('do the same to the Bus B and Empty Bus');

        const [authority] = goalState(onlyCard()).authorities;
        expect(authority).toMatchObject({ kind: 'perceptual' });
        expect([...new Set(authority?.goals.flatMap((goal) => goal.targetIds))]).toEqual(['bus-b']);
    });

    it('keeps the goals of a bus fed only through a send from a track with clips', async () => {
        routeSourcesToBuses();
        await repeatBusRecipeOnBusB();
        rewireBusB((tracks) =>
            tracks.map((track) =>
                track.id === VOCAL_ID ? { ...track, sends: [{ busId: 'bus-b', level: 1, preFader: false }] } : track
            )
        );

        await sendChatMessage('do the same to the Bus B');

        expectBusBGoalsKeptPendingMeasurement();
    });

    it('keeps the goals of a bus fed through another bus that a track with clips feeds', async () => {
        routeSourcesToBuses();
        await repeatBusRecipeOnBusB();
        rewireBusB((tracks) => tracks.map((track) => (track.id === 'bus-a' ? { ...track, outputId: 'bus-b' } : track)));

        await sendChatMessage('do the same to the Bus B');

        expectBusBGoalsKeptPendingMeasurement();
    });

    it('keeps the goals of a bus whose only feeder is a folder, whose audio comes through its children', async () => {
        routeSourcesToBuses();
        await repeatBusRecipeOnBusB();
        rewireBusB((tracks) => [
            ...tracks,
            {
                ...createTrack({ id: 'folder-feed', name: 'Feed', kind: 'folder' }),
                outputId: 'bus-b',
            },
        ]);

        await sendChatMessage('do the same to the Bus B');

        expectBusBGoalsKeptPendingMeasurement();
    });
});
