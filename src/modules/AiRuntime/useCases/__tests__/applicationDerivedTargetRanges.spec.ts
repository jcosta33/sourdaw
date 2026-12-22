import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { markerStore, trackStore, type Clip, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, resetActionReplayAuthority, setActionHistoryMetadataPort } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { chordTrackStore, defaultChordTrackState, midiStore } from '#/modules/MIDI/stores';
import { getChordTrackHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { clearAiHistory } from '../../stores/aiActionHistoryStore';
import { chatStore } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    pendingActionConfirmationStore,
} from '../../stores/pendingActionConfirmationStore';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { sendChatMessage } from '../sendChatMessage';
import { submitAdmittedPromptRequest } from '../submitAdmittedPromptRequest';

import {
    configureAiWorkflowCommandPreflightFixture,
    resetAiWorkflowCommandPreflightFixture,
} from './aiWorkflowCommandPreflightFixture';
import { literalMetricIntakeTurn } from './metricGoalWorkflowFixture';

const runtimeMocks = vi.hoisted(() => ({
    generateWebLlmCompletion: vi.fn(),
}));

vi.mock('../llmOrchestration/backendResolution/getBackendChain', () => ({ getBackendChain: () => ['webllm'] }));

vi.mock('../llmOrchestration/backendResolution/helpers', () => ({ resolveBackend: () => 'webllm' }));

vi.mock('../../repositories/webLlm/generateWebLlmCompletion', () => ({
    generateWebLlmCompletion: runtimeMocks.generateWebLlmCompletion,
}));

vi.mock('../../repositories/webLlm/isWebLlmLoaded', () => ({ isWebLlmLoaded: () => true }));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    resolveToasterPadBinding: () => null,
    setTrackGain: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackSoloGate: vi.fn(),
}));

vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    getAllSidechainRoutes: () => [],
}));

registerDeviceEnginePorts();

const SCOPE_REFUSAL = 'Provider attempted to enlarge or omit the application-owned scope.';
const SCOPE_REFUSAL_REPLY =
    "Command not executed: the plan's stated scope did not match its commands. Nothing was changed.";
const CONTRACT_REFUSAL = 'Provider command batch proposal does not match the strict catalog contract.';

type Range = { startBeat: number; endBeat: number };
type Call = { name: string; arguments: Record<string, unknown> };
type Plan = {
    calls: readonly Call[];
    targetRanges?: unknown;
    targetIds?: readonly string[];
    protectedRanges?: unknown;
    alternatives?: readonly unknown[];
    asList?: boolean;
    /** The model answers every turn after discovery with the same proposal. */
    repeatsProposal?: boolean;
};

const at = (...beats: number[]): Range[] => beats.map((beat) => ({ startBeat: beat, endBeat: beat }));

const chord = (beat: number, root: number): Call => ({
    name: 'addChordEvent',
    arguments: { beat, root, quality: 'major' },
});
const marker = (beat: number): Call => ({ name: 'addMarker', arguments: { beat, name: 'Chorus' } });
const notes = (clipId: string, ...startBeats: number[]): Call => ({
    name: 'addNotes',
    arguments: { clipId, notes: startBeats.map((startBeat) => ({ pitch: 60, startBeat, duration: 1, velocity: 100 })) },
});

const CHORD_PROMPT = 'Add C, F and G chords at bars 1, 2 and 3';
const THREE_CHORDS = [chord(0, 0), chord(4, 5), chord(8, 7)];
const CHORD_RANGES = at(0, 4, 8);
const NOTES_PROMPT = 'add notes to the Verse clip in bars 1 to 2';

function storeTrack(id: string, name: string, kind: Track['kind'], clips: Clip[]): Track {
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
        clips,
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

function midiClip(id: string, name: string, startBeat: number, endBeat: number): Clip {
    return {
        id,
        trackId: 'track-bass',
        name,
        type: 'midi',
        startBeat,
        endBeat,
        color: '#ffffff',
        gain: 1,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        muted: false,
        locked: false,
    };
}

function resetProject(): void {
    configureAiWorkflowCommandPreflightFixture();
    fillCommandRegisteredPorts();
    vi.clearAllMocks();
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('application derived target ranges');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    registerHandlerMap(getChordTrackHandlers());
    registerHandlerMap(getTransportHandlers());
    registerHandlerMap(getMidiNoteTransformHandlers());
    clearUndoHistory();
    resetActionReplayAuthority();
    setActionHistoryMetadataPort({
        record: () => [],
        markReverted: () => ({ status: 'unavailable' }),
        clear: () => undefined,
    });
    clearAiHistory();
    clearPendingActionConfirmations();
    agentRunLifecycle.clear();
    setArrangementEventBus({ emit: () => Promise.resolve() });
    setNotificationEventBus({ emit: vi.fn(() => Promise.resolve()), on: vi.fn(() => () => undefined) });
    macroStore.set({ macros: [], recording: false, currentRecording: [] });
    trackStore.set({
        tracks: [
            storeTrack('track-bass', 'Bass', 'midi', [
                midiClip('clip-verse', 'Verse', 0, 16),
                midiClip('clip-hook', 'Hook', 16, 32),
            ]),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    markerStore.set({ ...markerStore.value!, markers: [], sections: [] });
    chordTrackStore.set(defaultChordTrackState);
    transportStore.set(defaultTransportState);
    chatStore.set({ messages: [], isGenerating: false, enableReasoning: true, chatMode: 'prompt' });
}

/** Scripts the local model: intake, command discovery, then the one proposal under test. */
function scriptModel(plan: Plan): void {
    const capabilityIds = [...new Set(plan.calls.map((call) => call.name))];
    let turn = 0;
    runtimeMocks.generateWebLlmCompletion.mockImplementation((system: string, user: string) => {
        turn = plan.repeatsProposal === true ? Math.min(turn + 1, 3) : (turn % 3) + 1;
        if (turn === 1) {
            return Promise.resolve(JSON.stringify(literalMetricIntakeTurn(user, system)));
        }
        if (turn === 2) {
            return Promise.resolve(
                JSON.stringify([
                    { name: 'agent.catalog.discover', arguments: { category: 'command', names: capabilityIds } },
                ])
            );
        }
        const proposal = {
            semantic: { classification: 'simple', uncertainty: [] },
            objective: 'Do it.',
            constraints: [],
            scope: {
                targetIds: plan.targetIds ?? [],
                targetRanges: plan.targetRanges,
                protectedTargetIds: [],
                protectedRanges: plan.protectedRanges ?? [],
            },
            capabilityIds,
            assetIds: [],
            alternatives: plan.alternatives ?? [],
            validationStrategy: ['Validate.'],
            stoppingConditions: ['Stop.'],
        };
        const items = plan.calls.map((call, index) => ({ id: `item-${String(index)}`, ...call }));
        let body: Record<string, unknown> = { commands: plan.calls, plan: proposal };
        if (plan.asList) {
            body = { list: { schemaVersion: 1, items }, plan: proposal };
        }
        return Promise.resolve(JSON.stringify([{ name: 'command.batch.propose', arguments: body }]));
    });
}

async function ask(prompt: string, plan: Plan): Promise<void> {
    scriptModel(plan);
    flushAutomergeStorageWrites();
    await sendChatMessage(prompt);
}

function readProject() {
    return structuredClone({
        chords: chordTrackStore.value?.events,
        notes: midiStore.value?.notesByClipId,
        markers: markerStore.value?.markers,
        tracks: trackStore.value?.tracks,
    });
}

function writtenNoteBeats(clipId: string): number[] {
    return (midiStore.value?.notesByClipId[clipId] ?? []).map((note) => note.startBeat);
}

function proposedRanges() {
    return (pendingActionConfirmationStore.value?.confirmations ?? [])
        .filter((confirmation) => confirmation.status === 'proposed')
        .map((confirmation) => confirmation.approvalSnapshot.commandBatch?.authority.scope.targetRanges);
}

/** Runs the dip whose beats come from a section, and reads back the automation it wrote. */
async function dipLeadVocalInChorus(targetRanges: readonly Range[]) {
    registerHandlerMap(getAutomationHandlers());
    automationStore.set({ lanes: [] });
    trackStore.set({
        tracks: [storeTrack('track-vocal', 'Lead Vocal', 'audio', [])],
        selectedTrackId: null,
        ghostClips: [],
    });
    markerStore.set({
        ...markerStore.value!,
        sections: [{ id: 'section-chorus', name: 'Chorus', startBeat: 48, endBeat: 80, color: '#000000' }],
    });

    await ask('Dip the Lead Vocal by 6 dB in the Chorus.', {
        calls: [
            {
                name: 'automateParameterRange',
                arguments: {
                    trackId: 'track-vocal',
                    parameterId: 'gain',
                    range: { section: 'Chorus' },
                    deltaDb: -6,
                },
            },
        ],
        targetIds: ['track-vocal'],
        targetRanges,
    });

    const points = (automationStore.value?.lanes ?? []).flatMap((lane) => lane.points);
    return {
        error: lastReply()?.error,
        cards: proposedRanges(),
        beats: points.map((point) => point.beat),
        values: points.map((point) => point.value),
    };
}

function lastReply() {
    return chatStore.value?.messages.findLast((message) => message.role === 'assistant');
}

describe('application-derived plan target ranges', () => {
    beforeEach(resetProject);

    afterEach(() => {
        clearHandlerRegistry();
        resetAiWorkflowCommandPreflightFixture();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it.each([
        { stated: 'the exact ranges', targetRanges: CHORD_RANGES },
        { stated: 'an empty list', targetRanges: [] },
        { stated: 'no list', targetRanges: undefined },
        { stated: 'a null list', targetRanges: null },
        { stated: 'a wrong range', targetRanges: [{ startBeat: 0, endBeat: 12 }] },
        { stated: 'an extra range', targetRanges: [...CHORD_RANGES, { startBeat: 0, endBeat: 999 }] },
    ])('proposes the ranges of the commands when the model states $stated', async ({ targetRanges }) => {
        await ask(CHORD_PROMPT, { calls: THREE_CHORDS, targetRanges });

        expect(proposedRanges()).toEqual([CHORD_RANGES]);
    });

    it('proposes one card while every target range and an alternative carry an extra field', async () => {
        await ask(CHORD_PROMPT, {
            calls: THREE_CHORDS,
            targetRanges: CHORD_RANGES.map((range) => ({ ...range, label: 'chord' })),
            alternatives: [
                {
                    id: 'open-voicings',
                    label: 'Use open voicings',
                    changesAuthority: false,
                    description: 'Spread the notes of each chord.',
                },
            ],
        });

        expect(proposedRanges()).toEqual([CHORD_RANGES]);
    });

    it('proposes a time signature change stated by bar while the model states no beats', async () => {
        await ask('add a time signature change to 3/4 at bar 3', {
            calls: [
                {
                    name: 'addTimeSignatureChange',
                    arguments: { range: { startBar: 3, endBar: 3 }, numerator: 3, denominator: 4 },
                },
            ],
            targetRanges: [],
        });

        expect(proposedRanges()).toEqual([at(8)]);
    });

    it('replaces wrong ranges on the list route', async () => {
        await ask(CHORD_PROMPT, { calls: THREE_CHORDS, targetRanges: at(99), asList: true });

        expect(proposedRanges()).toEqual([CHORD_RANGES]);
    });

    it.each([
        { reach: 'a target no command touches', plan: { calls: THREE_CHORDS, targetIds: ['track-bass'] } },
        {
            reach: 'a protected range over an edit',
            plan: { calls: THREE_CHORDS, protectedRanges: [{ startBeat: 8, endBeat: 12 }] },
        },
        {
            reach: 'a protected range with an extra field over an edit',
            plan: { calls: THREE_CHORDS, protectedRanges: [{ startBeat: 8, endBeat: 12, label: 'keep' }] },
        },
        {
            reach: 'a protected range elsewhere',
            plan: { calls: THREE_CHORDS, protectedRanges: [{ startBeat: 32, endBeat: 36 }] },
        },
    ])('refuses $reach in the chat and says the scope did not match', async ({ plan }) => {
        const before = readProject();

        await ask(CHORD_PROMPT, { ...plan, targetRanges: CHORD_RANGES });

        expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
        expect(proposedRanges()).toEqual([]);
        expect(readProject()).toEqual(before);
    });

    it.each([
        { edit: 'a chord at a wrong beat', calls: [chord(0, 0), chord(4, 5), chord(12, 7)], told: 'truthfully' },
        { edit: 'a chord at a wrong beat', calls: [chord(0, 0), chord(4, 5), chord(12, 7)], told: 'hidden' },
        { edit: 'an extra chord', calls: [...THREE_CHORDS, chord(12, 2)], told: 'truthfully' },
        { edit: 'an extra chord', calls: [...THREE_CHORDS, chord(12, 2)], told: 'hidden' },
    ])('refuses $edit whose ranges are stated $told', async ({ calls, told }) => {
        const before = readProject();
        const truthful = calls.flatMap((call) => at(Number(call.arguments.beat)));

        await ask(CHORD_PROMPT, { calls, targetRanges: told === 'hidden' ? CHORD_RANGES : truthful });

        expect(lastReply()?.error).toContain('Provider action rejected: addChordEvent');
        expect(proposedRanges()).toEqual([]);
        expect(readProject()).toEqual(before);
    });

    it.each([{ form: 'a reversed range', targetRanges: [{ startBeat: 8, endBeat: 0 }] }])(
        'refuses $form',
        async ({ targetRanges }) => {
            const before = readProject();

            await ask(CHORD_PROMPT, { calls: THREE_CHORDS, targetRanges });

            expect(lastReply()?.error).toBe(`Provider action rejected: ${CONTRACT_REFUSAL}`);
            expect(proposedRanges()).toEqual([]);
            expect(readProject()).toEqual(before);
        }
    );

    it('tells the model which range has no beats and proposes nothing while it repeats it', async () => {
        const before = readProject();

        await ask(CHORD_PROMPT, { calls: THREE_CHORDS, targetRanges: [{}], repeatsProposal: true });

        // The fourth request is the one that follows the first proposal.
        const afterFirstProposal: unknown = runtimeMocks.generateWebLlmCompletion.mock.calls[3]?.[1];
        expect(afterFirstProposal).toContain('invalid-tool-arguments');
        expect(afterFirstProposal).toMatch(
            /command\.batch\.propose arguments do not match the advertised tool schema at [^:]*targetRanges[^:]*:/
        );
        expect(lastReply()?.error).toBe(
            'Provider planning rejected: Provider tool arguments missed the advertised contract on the final application tool-loop turn.'
        );
        expect(proposedRanges()).toEqual([]);
        expect(readProject()).toEqual(before);
    });

    it.each([
        { stated: 'an empty list', targetRanges: [] },
        { stated: 'no list', targetRanges: undefined },
    ])("uses the application's own ranges when the model states $stated for notes", async ({ targetRanges }) => {
        await ask(NOTES_PROMPT, { calls: [notes('clip-verse', 4)], targetIds: ['clip-verse'], targetRanges });

        expect(writtenNoteBeats('clip-verse')).toEqual([4]);
    });

    it.each([
        { stated: 'its exact range', beats: [4], targetRanges: at(4) },
        { stated: 'a range of its own for each note', beats: [0, 4], targetRanges: at(0, 4) },
    ])('writes notes when the model states $stated', async ({ beats, targetRanges }) => {
        await ask(NOTES_PROMPT, { calls: [notes('clip-verse', ...beats)], targetIds: ['clip-verse'], targetRanges });

        expect(writtenNoteBeats('clip-verse')).toEqual(beats);
    });

    it('writes a note listed by its clip-relative beat into a clip that does not start at beat 0', async () => {
        await ask('add notes to the Hook clip in bars 5 to 6', {
            calls: [notes('clip-hook', 0)],
            targetIds: ['clip-hook'],
            targetRanges: [{ startBeat: 0, endBeat: 8 }],
        });

        expect(writtenNoteBeats('clip-hook')).toEqual([0]);
    });

    it.each([
        { left: 'the only note', beats: [12], targetRanges: at(4) },
        { left: 'one of several notes', beats: [0, 4], targetRanges: at(0) },
    ])("refuses notes when the model's ranges leave out $left", async ({ beats, targetRanges }) => {
        const before = readProject();

        await ask(NOTES_PROMPT, { calls: [notes('clip-verse', ...beats)], targetIds: ['clip-verse'], targetRanges });

        expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
        expect(readProject()).toEqual(before);
    });

    const mixedPrompt = 'add notes to the Verse clip in bars 1 to 2 and add a marker at beat 16 named Chorus';
    const mixedCalls = [notes('clip-verse', 4), marker(16)];

    it("accepts stated ranges that leave the other command's range out while every note is covered", async () => {
        await ask(mixedPrompt, { calls: mixedCalls, targetIds: ['clip-verse'], targetRanges: at(4) });

        expect(proposedRanges()).toEqual([at(4, 16)]);
    });

    it("refuses the batch in the chat when the other command's range leaves a note out", async () => {
        const before = readProject();

        await ask(mixedPrompt, { calls: mixedCalls, targetIds: ['clip-verse'], targetRanges: at(16) });

        expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
        expect(readProject()).toEqual(before);
    });

    it('accepts exact ranges for a clip on a track the same batch creates', async () => {
        await ask(
            'add a midi track named Blues Comp and add a midi clip named Twelve Bar on the Blues Comp track from beat 0 to beat 12',
            {
                calls: [
                    { name: 'addTrack', arguments: { name: 'Blues Comp', kind: 'midi', binding: 'comp' } },
                    { name: 'addClip', arguments: { trackId: '$comp', startBeat: 0, endBeat: 12, name: 'Twelve Bar' } },
                ],
                targetRanges: [{ startBeat: 0, endBeat: 12 }],
            }
        );

        expect(proposedRanges()).toEqual([[{ startBeat: 0, endBeat: 12 }]]);
        await confirmPendingChatActions({
            confirmationId: pendingActionConfirmationStore.value!.confirmations[0]!.id,
        });

        expect(lastReply()?.error).toBeUndefined();
        expect(
            trackStore.value?.tracks
                .find((track) => track.name === 'Blues Comp')
                ?.clips.map((clip) => [clip.startBeat, clip.endBeat])
        ).toEqual([[0, 12]]);
    });

    it('writes a section dip the same with or without stated ranges', async () => {
        const exact = await dipLeadVocalInChorus([{ startBeat: 48, endBeat: 80 }]);
        resetProject();

        const unstated = await dipLeadVocalInChorus([]);

        expect(exact).toMatchObject({ error: undefined, cards: [] });
        expect([Math.min(...exact.beats), Math.max(...exact.beats)]).toEqual([48, 80]);
        expect(unstated).toEqual(exact);
    });

    // The empty list already reached its card before beat ranges were derived; the missing list did not.
    it.each([
        { stated: 'an empty list', targetRanges: [] },
        { stated: 'no list', targetRanges: undefined },
    ])('brings a Prompt Bar request to its card at the command beats with $stated', async ({ targetRanges }) => {
        scriptModel({ calls: THREE_CHORDS, targetRanges });
        flushAutomergeStorageWrites();

        const submitted = await submitAdmittedPromptRequest({ prompt: CHORD_PROMPT, source: 'prompt-bar' });

        expect(submitted.status).toBe('awaiting-approval');
        expect(proposedRanges()).toEqual([CHORD_RANGES]);
    });

    it('keeps the generic text for a failure that is not a scope mismatch', async () => {
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());

        await ask(CHORD_PROMPT, { calls: THREE_CHORDS, targetRanges: CHORD_RANGES });

        expect(lastReply()?.content).toBe('Failed to execute prompt command.');
    });
});
