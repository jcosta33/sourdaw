import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { trackStore } from '#/modules/Arrangement/stores';
import { type renderTrackSubgraphOffline } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { registerHandlerMap } from '#/modules/Command/stores';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { projectStore } from '#/modules/Project/stores';

import { DEFAULT_AGENT_RESOURCE_LIMITS } from '../../models/AgentResourceLimits';
import { type ToolCallResult } from '../../models/ToolCallResult';
import { agentResourceLimitsStore } from '../../stores/agentResourceLimitsStore';
import { chatStore } from '../../stores/chatStore';
import { readScheduledVibeRunPlan } from '../../validators/readScheduledVibeRunPlan';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { sendChatMessage } from '../sendChatMessage';
import {
    VIBE_BATCH_VALUE_CHOOSE_TOOL_NAME,
    VIBE_BATCH_VALUE_KEEP_DEFAULTS_TOOL_NAME,
} from '../vibeRun/buildVibeBatchValueRequest';

import { configureMetricGoalProject, resetMetricGoalProject } from './metricGoalWorkflowFixture';
import {
    prepareVibeRunEngine,
    proposedVibeCards,
    releaseVibeRunEngine,
    renderVibeTimeline,
    requireOnlyProposedVibeCard,
    scriptVibeBriefRoute,
    seedVibeBrief,
    sendVibeMessage,
    VIBE_BRIEF_REVISION,
    VIBE_TEMPO,
    vibeCardContent,
    vibeSections,
    vibeTrack,
    type VibeConfirmation,
} from './vibeRunProjectFixture';

registerDeviceEnginePorts();
registerSupportingServicePorts();

/**
 * "Make it warmer, do not touch the bass": the application reads the Bass protection from the request,
 * so a plan that leaves it out of its declared scope is still held to it.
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

/**
 * Whether the fixture's figures move the way each recipe expects is not what these cases observe, so
 * a batch whose figures were read and compared but fell outside tolerance is admitted.
 */
vi.mock('../evaluateMetricGoalAdmission', async (importOriginal) => {
    const original = await importOriginal<typeof import('../evaluateMetricGoalAdmission')>();
    return {
        ...original,
        evaluateMetricGoalAdmission: (input: Parameters<typeof original.evaluateMetricGoalAdmission>[0]) => {
            const evaluation = original.evaluateMetricGoalAdmission(input);
            if (evaluation.failure === 'out-of-tolerance') {
                return { ...evaluation, status: 'verified' as const, failure: null };
            }
            return evaluation;
        },
    };
});

// A committed batch builds a live strip and its devices on this context. Any node kind the test
// context lacks is an inert node, as in the role-family vibe run spec.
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
    const createInertMember = () => Object.assign(() => undefined, createAudioParam(0));
    const createInertNode = (): unknown =>
        new Proxy(createNode(), {
            get: (node: Record<string | symbol, unknown>, key) => (key in node ? node[key] : createInertMember()),
        });
    const withInertNodes = (context: AudioContext): AudioContext =>
        new Proxy(context, {
            get: (target, key) => {
                const value: unknown = Reflect.get(target, key, target);
                if (typeof value === 'function') {
                    return (value as (...args: unknown[]) => unknown).bind(target);
                }
                return value === undefined && typeof key === 'string' && key.startsWith('create')
                    ? createInertNode
                    : value;
            },
        });
    function AudioContextWithDeviceNodes(options?: AudioContextOptions): AudioContext {
        const context = new OriginalAudioContext(options);
        return withInertNodes(
            Object.assign(context, {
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
            })
        );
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
    renderTrackSubgraphOffline: vi.fn<typeof renderTrackSubgraphOffline>(),
    renderOffline: vi.fn(),
    renderOfflineInput: vi.fn(),
    updateDeviceParam: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    ...audio,
}));

const REQUEST = 'Make it warmer, do not touch the bass';
const SCOPE_REFUSAL = 'Provider attempted to enlarge or omit the application-owned scope.';
const SONG_BEATS = 16;
const SECTIONS = vibeSections(['Verse', 'Chorus'], 8);
const TRACKS = [
    { id: 'track-vocals', name: 'Vocals', role: 'lead vocal' },
    { id: 'track-bass', name: 'Bass', role: 'bass' },
    { id: 'track-guitar', name: 'Guitar', role: 'guitar' },
    { id: 'track-keys', name: 'Keys', role: 'keys' },
];
const BASS_DEVICE_ID = 'device-bass-limiter';
const BASS_DEVICE = {
    id: BASS_DEVICE_ID,
    name: 'Bass Limiter',
    type: 'builtin-limiter',
    bypassed: false,
    parameterValues: { threshold: -6 },
};
const BASS_LANE = {
    id: 'lane-bass-gain',
    trackId: 'track-bass',
    parameterId: 'gain',
    parameterName: 'Volume',
    points: [
        { beat: 0, value: 0.8, curve: 'linear' as const, tension: 0 },
        { beat: 8, value: 0.6, curve: 'linear' as const, tension: 0 },
    ],
    objects: [],
    visible: true,
    enabled: true,
    collapsed: false,
    minValue: 0,
    maxValue: 1,
};
/** A whole run renders through the real measurement path, which takes longer than a unit case. */
const RUN_TIMEOUT_MS = 120_000;

function projectState(): string {
    return JSON.stringify({
        tracks: trackStore.value?.tracks,
        brief: projectStore.value?.productionBrief,
    });
}

/** Bass's own data: its track with its clips and devices, and its automation lanes. */
function bassBytes(): string {
    return JSON.stringify({
        track: trackStore.value?.tracks.find((track) => track.id === 'track-bass'),
        lanes: automationStore.value?.lanes.filter((lane) => lane.trackId === 'track-bass'),
    });
}

function projectTracks() {
    return TRACKS.map((spec) => {
        const track = vibeTrack(spec, SONG_BEATS);
        if (spec.id !== 'track-bass') {
            return track;
        }
        return { ...track, devices: [structuredClone(BASS_DEVICE)] };
    });
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A choice of every pair and parameter the batch's value request lists, at its catalogue default. */
function validChoices(userMessage: string) {
    const message: unknown = JSON.parse(userMessage);
    let request = message;
    if (isRecord(message) && isRecord(message.request)) {
        request = message.request;
    }
    if (!isRecord(request) || !Array.isArray(request.pairs)) {
        throw new TypeError('Expected the value request to list its pairs');
    }
    return request.pairs.map((pair: unknown) => {
        if (!isRecord(pair) || !Array.isArray(pair.parameters)) {
            throw new TypeError('Expected a value request pair');
        }
        const values = pair.parameters.map((parameter: unknown) => {
            if (!isRecord(parameter)) {
                throw new TypeError('Expected a parameter window');
            }
            return { step: parameter.step, paramId: parameter.paramId, value: parameter.catalogueDefault };
        });
        return { targetId: pair.targetId, recipeId: pair.recipeId, values };
    });
}

type ValueReply = (choices: ReturnType<typeof validChoices>) => ToolCallResult[];

function chooseCall(choices: unknown[], extra: Record<string, unknown> = {}): ToolCallResult {
    return { id: 'values', name: VIBE_BATCH_VALUE_CHOOSE_TOOL_NAME, arguments: { ...extra, choices } };
}

const REMOVE_BASS_DEVICE: ToolCallResult = {
    id: 'remove',
    name: 'removeDevice',
    arguments: { deviceId: BASS_DEVICE_ID },
};

/** The brief turns are scripted as usual, and every batch's value request gets `reply`. */
function scriptValueReplies(reply: ValueReply): { count: () => number } {
    const briefRoute = vi.mocked(generateToolPlanningOutcome).getMockImplementation();
    if (briefRoute === undefined) {
        throw new Error('Script the brief route before its value replies.');
    }
    let requests = 0;
    vi.mocked(generateToolPlanningOutcome).mockImplementation(async (...args) => {
        const [, userMessage, schemas] = args;
        if (!schemas.some((schema) => schema.function.name === VIBE_BATCH_VALUE_KEEP_DEFAULTS_TOOL_NAME)) {
            return briefRoute(...args);
        }
        requests += 1;
        return { status: 'complete', toolCalls: reply(validChoices(userMessage)), proposal: null };
    });
    return { count: () => requests };
}

function plannedBatches(brief: VibeConfirmation) {
    const schedule = agentRunLifecycle.get(brief.runId)?.plan?.batchSchedule;
    if (schedule?.kind !== 'vibe-run') {
        throw new Error(`Expected a scheduled vibe run: ${vibeCardContent(brief)}`);
    }
    return readScheduledVibeRunPlan(schedule.serializedPlan)?.batches ?? [];
}

async function confirm(card: VibeConfirmation): Promise<void> {
    await expect(confirmPendingChatActions({ confirmationId: card.id })).resolves.toEqual({ status: 'executed' });
}

/** Confirms the brief and then every later batch, handing each batch card to `inspect` first. */
async function runToTheEnd(brief: VibeConfirmation, inspect: (card: VibeConfirmation) => void): Promise<void> {
    const batches = plannedBatches(brief);
    expect(batches.length).toBeGreaterThan(0);
    await confirm(brief);
    for (let index = 0; index < batches.length; index += 1) {
        const card = requireOnlyProposedVibeCard();
        expect(card.protectedUnchanged).toEqual([{ id: 'track-bass', name: 'Bass' }]);
        inspect(card);
        await confirm(card);
    }
    expect(proposedVibeCards()).toEqual([]);
    expect(agentRunLifecycle.get(brief.runId)?.phase).toBe('completed');
}

function protectedLine(content: string): string | undefined {
    return content.split('\n').find((line) => line.startsWith('Protected unchanged: '));
}

beforeEach(() => {
    configureMetricGoalProject({
        label: 'undeclared protection chat request test',
        tempo: VIBE_TEMPO,
        tracks: projectTracks(),
        sections: SECTIONS,
    });
    registerHandlerMap(getProjectHandlers());
    prepareVibeRunEngine();
    seedVibeBrief();
    automationStore.set({ lanes: [structuredClone(BASS_LANE)] });
    vi.mocked(generateToolPlanningOutcome).mockReset();
    audio.renderTrackSubgraphOffline
        .mockReset()
        .mockImplementation(async (input) => renderVibeTimeline(input, () => 1));
});

afterEach(() => {
    releaseVibeRunEngine(TRACKS);
    agentResourceLimitsStore.set(DEFAULT_AGENT_RESOURCE_LIMITS);
    automationStore.set({ lanes: [] });
    resetMetricGoalProject();
    vi.restoreAllMocks();
});

describe(`a whole-project request "${REQUEST}"`, () => {
    it.each([
        { label: 'declares Bass protected', protectedTargetIds: ['track-bass'] },
        { label: 'leaves Bass out of its protected scope', protectedTargetIds: [] },
    ])(
        'accepts a brief that $label, plans no batch for Bass and leaves Bass byte-identical',
        async ({ protectedTargetIds }) => {
            scriptVibeBriefRoute({ descriptors: ['warm'], protectedTargetIds });

            await sendVibeMessage(REQUEST, (prompt) => sendChatMessage(prompt));

            const brief = requireOnlyProposedVibeCard();
            expect(brief.protectedUnchanged).toEqual([{ id: 'track-bass', name: 'Bass' }]);
            expect(protectedLine(vibeCardContent(brief))).toBe('Protected unchanged: "Bass" (track-bass)');
            const batched = plannedBatches(brief).flatMap((batch) => batch.targetIds);
            expect(batched.length).toBeGreaterThan(0);
            expect(batched).not.toContain('track-bass');

            const before = bassBytes();
            await runToTheEnd(brief, () => undefined);
            expect(bassBytes()).toBe(before);
        },
        RUN_TIMEOUT_MS
    );

    // Red when a value reply that reaches for Bass is read instead of refused whole.
    it.each<{ label: string; reply: ValueReply; refusal: RegExp }>([
        {
            label: 'adds a choice for the Bass track',
            reply: (choices) => [chooseCall([...choices, { ...choices[0], targetId: 'track-bass' }])],
            refusal: /choices\[\d+\]\.targetId track-bass is not a target of this batch/u,
        },
        {
            label: 'adds a choice for a device on Bass',
            reply: (choices) => [chooseCall([...choices, { ...choices[0], targetId: BASS_DEVICE_ID }])],
            refusal: /choices\[\d+\]\.targetId device-bass-limiter is not a target of this batch/u,
        },
        {
            label: 'calls a command that removes the Bass device',
            reply: () => [REMOVE_BASS_DEVICE],
            refusal: /the reply called removeDevice, which this request did not offer/u,
        },
        {
            label: 'sends that command beside a valid choice',
            reply: (choices) => [chooseCall(choices), REMOVE_BASS_DEVICE],
            refusal: /the reply made more than one call; call exactly one tool, once/u,
        },
    ])(
        'refuses a batch value reply that $label, and leaves Bass byte-identical',
        async ({ reply, refusal }) => {
            scriptVibeBriefRoute({ descriptors: ['warm'], protectedTargetIds: [] });
            const values = scriptValueReplies(reply);
            await sendVibeMessage(REQUEST, (prompt) => sendChatMessage(prompt));
            const brief = requireOnlyProposedVibeCard();
            const before = bassBytes();

            await runToTheEnd(brief, (card) => {
                const content = vibeCardContent(card);
                expect(content).toContain('the hosted reply was refused, and so was its correction');
                expect(content).toMatch(refusal);
                expect(JSON.stringify(card.actions)).not.toMatch(/track-bass|device-bass/u);
            });

            // One request and one correction for each batch.
            expect(values.count()).toBe(2 * plannedBatches(brief).length);
            expect(bassBytes()).toBe(before);
        },
        RUN_TIMEOUT_MS
    );

    // The reader takes a choice's target, recipe and values alone, so anything else in it is dropped.
    it(
        'ignores a device id and a command added to an otherwise valid value reply',
        async () => {
            scriptVibeBriefRoute({ descriptors: ['warm'], protectedTargetIds: [] });
            const extras = { deviceId: BASS_DEVICE_ID, commands: [{ name: 'removeDevice' }] };
            const values = scriptValueReplies((choices) => [
                chooseCall(
                    choices.map((choice) => ({ ...choice, ...extras })),
                    extras
                ),
            ]);
            await sendVibeMessage(REQUEST, (prompt) => sendChatMessage(prompt));
            const brief = requireOnlyProposedVibeCard();
            const before = bassBytes();

            await runToTheEnd(brief, (card) => {
                expect(vibeCardContent(card)).toContain('values chosen from measurements');
                expect(JSON.stringify(card.actions)).not.toMatch(/track-bass|device-bass|removeDevice/u);
            });

            expect(values.count()).toBe(plannedBatches(brief).length);
            expect(bassBytes()).toBe(before);
        },
        RUN_TIMEOUT_MS
    );

    it.each([
        {
            label: 'leaves Bass out and declares a target the application did not read',
            protectedTargetIds: [],
            targetIds: ['track-vocals'],
        },
        {
            label: 'declares extra protection the request never asked for',
            protectedTargetIds: ['track-bass', 'track-guitar'],
            targetIds: [],
        },
    ])(
        'refuses a brief that $label',
        async ({ protectedTargetIds, targetIds }) => {
            scriptVibeBriefRoute({ descriptors: ['warm'], protectedTargetIds, targetIds });
            const before = projectState();

            await sendVibeMessage(REQUEST, (prompt) => sendChatMessage(prompt));

            expect(proposedVibeCards()).toEqual([]);
            expect(chatStore.value?.messages.at(-1)?.error).toBe(SCOPE_REFUSAL);
            expect(projectState()).toBe(before);
            expect(projectStore.value?.productionBrief.revision).toBe(VIBE_BRIEF_REVISION);
        },
        RUN_TIMEOUT_MS
    );
});
