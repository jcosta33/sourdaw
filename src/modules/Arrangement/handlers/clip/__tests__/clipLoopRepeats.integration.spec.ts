import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { projectOfflineAudioClipPlaybacks } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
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
import { projectMidiClipPlayback } from '#/modules/MIDI/useCases';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { captureAudioSourceState } from '#/utils/audioSourceTime';
import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { forEachMidiNoteRect, resolveMidiPitchWindow } from '../../../models/InlineMidiGeometry';
import { type Clip } from '../../../models/Track';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { handleTrimClipEnd } from '../handleTrimClipEnd';

const mocks = vi.hoisted(() => ({ notifyUser: vi.fn() }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const CLIP_ID = 'clip-loop';
const TRIPLET_LENGTH = 4 / 3;

function seedClip(overrides: Partial<Clip>): void {
    const clip = ClipDummy.create({
        id: CLIP_ID,
        name: 'Riff',
        trackId: 'track-1',
        type: 'midi',
        startBeat: 0,
        endBeat: TRIPLET_LENGTH,
        ...overrides,
    });
    const track = TrackDummy.create({ id: 'track-1', name: 'Keys', kind: clip.type, clips: [clip] });
    trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    midiStore.set({
        probabilitySeed: 1,
        notesByClipId: {
            [CLIP_ID]: [
                { id: 'note-head', pitch: 60, startBeat: 0, duration: 1 / 3, velocity: 80 },
                { id: 'note-late', pitch: 64, startBeat: 2 / 3, duration: 1 / 3, velocity: 90 },
            ],
        },
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    flushAutomergeStorageWrites();
}

function readClip(): Clip {
    const clip = trackStore.value?.tracks.flatMap((track) => track.clips).find((candidate) => candidate.id === CLIP_ID);
    if (!clip) {
        throw new Error('Expected the clip');
    }
    return structuredClone(clip);
}

async function run(action: AppAction): Promise<void> {
    await executeAppAction(action);
    flushAutomergeStorageWrites();
}

const enableLoop = () => run({ type: 'setClipLoop', payload: { clipId: CLIP_ID, enabled: true } });
const disableLoop = () => run({ type: 'setClipLoop', payload: { clipId: CLIP_ID, enabled: false } });
const trimEnd = (newEndBeat: number) => run({ type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat } });

async function stepBack(): Promise<void> {
    await undo();
    flushAutomergeStorageWrites();
}

async function stepForward(): Promise<void> {
    await redo();
    flushAutomergeStorageWrites();
}

function playedNoteBeats(): number[] {
    const notes = midiStore.value?.notesByClipId[CLIP_ID] ?? [];
    return projectMidiClipPlayback({ notes, controlChanges: [], clip: readClip() })
        .notes.map((note) => note.startBeat)
        .sort((left, right) => left - right);
}

/** Beats the timeline draws note bars at, over a frame one pixel per hundredth of a beat. */
function drawnNoteBeats(): number[] {
    const clip = { ...readClip(), midiNotes: midiStore.value?.notesByClipId[CLIP_ID] ?? [] };
    const duration = clip.endBeat - clip.startBeat;
    const frame = { x: 0, width: duration * 100, contentTop: 0, contentHeight: 100 };
    const beats: number[] = [];
    forEachMidiNoteRect(
        clip,
        frame,
        resolveMidiPitchWindow(clip.midiNotes, false, frame.contentHeight),
        { inline: false },
        (_note, box) => beats.push(box.x / 100)
    );
    return beats.sort((left, right) => left - right);
}

function exportedPlaybacks() {
    return projectOfflineAudioClipPlaybacks({
        clip: readClip(),
        bufferDurationSeconds: 10,
        regionStartBeat: 0,
        regionStartSec: 0,
        durationSeconds: 60,
        compensationDelay: 0,
        projectBeatToSeconds: (beat) => beat / 2,
        resolveTempoAtBeat: () => 120,
    });
}

function exportedAudioPasses(): { startSec: number; bufferOffsetSec: number; playDuration: number }[] {
    return exportedPlaybacks().map(({ startSec, bufferOffsetSec, playDuration }) => ({
        startSec,
        bufferOffsetSec,
        playDuration,
    }));
}

function expectBeats(actual: number[], expected: number[]): void {
    expect(actual).toHaveLength(expected.length);
    for (const [index, beat] of expected.entries()) {
        expect(actual[index]).toBeCloseTo(beat, 9);
    }
}

function expectPasses(passCount: number, passSeconds: number, lastPassSeconds: number): void {
    const passes = exportedAudioPasses();
    expect(passes).toHaveLength(passCount);
    for (const [index, pass] of passes.entries()) {
        expect(pass.startSec).toBeCloseTo(index * passSeconds, 9);
        expect(pass.bufferOffsetSec).toBeCloseTo(0, 9);
        expect(pass.playDuration).toBeCloseTo(index === passCount - 1 ? lastPassSeconds : passSeconds, 9);
    }
}

/** Passes open every 4/3 beats and the clip ends at 4.5, half a beat into the fourth. */
const EXTENDED_END = 4.5;
const REPEATED_BEATS = [0, 2 / 3, 4 / 3, 2, 8 / 3, 10 / 3, 4];

describe('a looped clip repeats when its end is dragged out', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('clip loop repeats');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        takeLaneStore.set({ lanes: [] });
        clearUndoHistory();
        resetActionReplayAuthority();
        mocks.notifyUser.mockClear();
        transportStore.set(defaultTransportState);
        tempoMapStore.set({ changes: [] });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearHandlerRegistry();
        removeCrdtDoc('root');
    });

    it.each(['midi', 'audio'] as const)('stores the length of a %s clip when its loop turns on', async (type) => {
        seedClip({ type });

        await enableLoop();

        expect(readClip().loopLength).toBe(TRIPLET_LENGTH);
    });

    it('keeps a length the clip already stores', async () => {
        seedClip({ endBeat: 8, loopLength: 2 });

        await enableLoop();

        expect(readClip().loopLength).toBe(2);
    });

    it('takes the length away on undo and puts it back on redo', async () => {
        seedClip({});
        const before = readClip();

        await enableLoop();
        const enabled = readClip();
        await stepBack();

        expect(readClip()).toStrictEqual(before);

        await stepForward();

        expect(readClip()).toStrictEqual(enabled);
    });

    it('repeats the content in playback and on the timeline', async () => {
        seedClip({});
        await enableLoop();

        await trimEnd(EXTENDED_END);

        expect(readClip().loopLength).toBe(TRIPLET_LENGTH);
        expectBeats(playedNoteBeats(), REPEATED_BEATS);
        expectBeats(drawnNoteBeats(), REPEATED_BEATS);
    });

    it('repeats the audio passes of an export', async () => {
        seedClip({ type: 'audio', audioBufferId: 'buffer-1' });
        await enableLoop();

        await trimEnd(EXTENDED_END);

        expect(readClip().loopLength).toBe(TRIPLET_LENGTH);
        expectPasses(4, TRIPLET_LENGTH / 2, (EXTENDED_END - 3 * TRIPLET_LENGTH) / 2);
    });

    it.each([
        { name: 'a part pass at the end', length: TRIPLET_LENGTH, draggedEnd: EXTENDED_END, passCount: 4 },
        // Ten beats over five thirds of a beat divides to a hair above six.
        { name: 'whole passes to the end', length: 5 * (1 / 3), draggedEnd: 10, passCount: 6 },
    ])('fades out only the last pass, with $name', async ({ length, draggedEnd, passCount }) => {
        seedClip({ type: 'audio', audioBufferId: 'buffer-1', endBeat: length, fadeOutBeats: 0.5 });
        await enableLoop();

        await trimEnd(draggedEnd);

        const playbacks = exportedPlaybacks();
        expect(playbacks).toHaveLength(passCount);
        expect(playbacks.flatMap((playback, index) => (playback.fadeOut ? [index] : []))).toEqual([passCount - 1]);
    });

    it('steps back from the extended clip to the clip before the toggle', async () => {
        seedClip({});
        const before = readClip();
        await enableLoop();
        const enabled = readClip();
        await trimEnd(EXTENDED_END);
        const extended = readClip();

        await stepBack();
        expect(readClip()).toStrictEqual(enabled);
        await stepBack();
        expect(readClip()).toStrictEqual(before);

        await stepForward();
        await stepForward();
        expect(readClip()).toStrictEqual(extended);
    });

    it('keeps length and end when the loop turns off, and repeats again when it turns on', async () => {
        seedClip({});
        await enableLoop();
        await trimEnd(EXTENDED_END);
        const extended = readClip();

        await disableLoop();
        const disabled = readClip();

        expect(disabled.loopLength).toBe(TRIPLET_LENGTH);
        expect(disabled.endBeat).toBe(EXTENDED_END);
        expectBeats(playedNoteBeats(), [0, 2 / 3]);

        await enableLoop();

        expect(readClip().loopLength).toBe(TRIPLET_LENGTH);
        expectBeats(playedNoteBeats(), REPEATED_BEATS);

        await stepBack();
        expect(readClip()).toStrictEqual(disabled);
        await stepBack();
        expect(readClip()).toStrictEqual(extended);
    });

    it('replays a toggle entry recorded before the length was carried', async () => {
        seedClip({ loopEnabled: true, loopOriginBeat: 0 });
        const looped = readClip();

        await run({
            type: 'restoreClipLoop',
            payload: {
                clipId: CLIP_ID,
                expected: { present: true, enabled: true },
                replacement: { present: false, enabled: false, loopOriginBeat: null },
            },
        });
        await run({
            type: 'restoreClipLoop',
            payload: {
                clipId: CLIP_ID,
                expected: { present: false, enabled: false },
                replacement: { present: true, enabled: true },
            },
        });

        expect(readClip()).toStrictEqual(looped);
        expect(Object.hasOwn(readClip(), 'loopLength')).toBe(false);
    });

    it('commits a revert-origin legacy trim entry without inventing loop fields', async () => {
        seedClip({ endBeat: 12, loopEnabled: true });
        const inverseAction = { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 8 } } as const;

        await executeAppAction(inverseAction, {
            undoEntryId: 'legacy-loop-free-trim',
            replaysRecordedAction: true,
            forwardOrigin: 'revert',
        });
        flushAutomergeStorageWrites();

        const entry = undoHistoryStore.value?.past.at(-1);
        expect(entry).toMatchObject({
            kind: 'action',
            forwardOrigin: 'revert',
            action: inverseAction,
            inverseAction: {
                type: 'trimClipEnd',
                payload: { clipId: CLIP_ID, newEndBeat: 12, expectedEndBeat: 8 },
            },
            redoAction: {
                type: 'trimClipEnd',
                payload: { clipId: CLIP_ID, newEndBeat: 8, expectedEndBeat: 12 },
            },
        });
        if (entry?.kind !== 'action') {
            throw new Error('Expected the legacy revert entry');
        }
        expect(entry.inverseAction).not.toHaveProperty('payload.loopChange');
        expect(entry.redoAction).not.toHaveProperty('payload.loopChange');
        expect(handleTrimClipEnd.validateSessionEntry?.(entry)).toBe(true);
        expect(readClip()).toMatchObject({ endBeat: 8, loopEnabled: true });
        expect(Object.hasOwn(readClip(), 'loopLength')).toBe(false);
        expect(Object.hasOwn(readClip(), 'loopOriginBeat')).toBe(false);
    });

    it('undoes and redoes a grouped loop-field trim as one batch', async () => {
        seedClip({ loopEnabled: true });
        const before = readClip();
        const groupId = 'loop-trim-group';

        await executeAppAction({ type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 4 } }, { groupId });
        flushAutomergeStorageWrites();
        await executeAppAction({ type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 6 } }, { groupId });
        flushAutomergeStorageWrites();

        expect(readClip()).toMatchObject({ endBeat: 6, loopLength: TRIPLET_LENGTH });
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        await stepBack();
        expect(readClip()).toStrictEqual(before);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(undoHistoryStore.value?.future).toHaveLength(2);

        await stepForward();
        expect(readClip()).toMatchObject({ endBeat: 6, loopLength: TRIPLET_LENGTH });
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        expect(undoHistoryStore.value?.future).toHaveLength(0);
    });

    it('undoes grouped legacy no-loopChange trims without inventing loop fields', async () => {
        seedClip({ loopEnabled: true, endBeat: 12 });
        const before = readClip();
        const groupId = 'legacy-trim-group';
        const groupLabel = 'Legacy trims';
        undoHistoryStore.set({
            past: [
                {
                    kind: 'action',
                    id: 'legacy-trim-older',
                    label: 'Trim clip end',
                    timestamp: 1,
                    source: 'manual',
                    groupId,
                    groupLabel,
                    action: { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 8 } },
                    inverseAction: { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 4 } },
                    redoAction: { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 8 } },
                },
                {
                    kind: 'action',
                    id: 'legacy-trim-newer',
                    label: 'Trim clip end',
                    timestamp: 2,
                    source: 'manual',
                    groupId,
                    groupLabel,
                    action: { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 12 } },
                    inverseAction: { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 8 } },
                    redoAction: { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 12 } },
                },
            ],
            future: [],
        });

        expect(before.loopEnabled).toBe(true);
        expect(Object.hasOwn(before, 'loopLength')).toBe(false);
        await stepBack();
        const reverted = readClip();
        expect(reverted).toMatchObject({ endBeat: 4, loopEnabled: true });
        expect(Object.hasOwn(reverted, 'loopLength')).toBe(false);
        expect(Object.hasOwn(reverted, 'loopOriginBeat')).toBe(false);
    });

    describe('a clip saved looping with no length', () => {
        const savedClip = { loopEnabled: true, loopOriginBeat: 0 };

        it('plays as before until its end moves, then repeats what it played', async () => {
            seedClip(savedClip);
            const saved = readClip();
            expectBeats(playedNoteBeats(), [0, 2 / 3]);

            await trimEnd(EXTENDED_END);

            expect(readClip().loopLength).toBe(TRIPLET_LENGTH);
            expectBeats(playedNoteBeats(), REPEATED_BEATS);
            const extended = readClip();

            await stepBack();
            expect(readClip()).toStrictEqual(saved);
            expect(Object.hasOwn(readClip(), 'loopLength')).toBe(false);

            await stepForward();
            expect(readClip()).toStrictEqual(extended);
        });

        it('gets its content back after being trimmed in and dragged out again', async () => {
            seedClip(savedClip);

            await trimEnd(1 / 3);
            expectBeats(playedNoteBeats(), [0]);
            await trimEnd(TRIPLET_LENGTH);

            expect(readClip().loopLength).toBe(TRIPLET_LENGTH);
            expectBeats(playedNoteBeats(), [0, 2 / 3]);
        });

        it('stores the played length for a fresh guarded end extension', async () => {
            seedClip(savedClip);
            const saved = readClip();

            await run({
                type: 'trimClipEnd',
                payload: { clipId: CLIP_ID, newEndBeat: EXTENDED_END, expectedEndBeat: TRIPLET_LENGTH },
            });

            expect(readClip().loopLength).toBe(TRIPLET_LENGTH);
            expectBeats(playedNoteBeats(), REPEATED_BEATS);
            const extended = readClip();

            await stepBack();
            expect(readClip()).toStrictEqual(saved);
            expect(Object.hasOwn(readClip(), 'loopLength')).toBe(false);

            await stepForward();
            expect(readClip()).toStrictEqual(extended);
        });

        it('keeps no length when a recorded trim from before the field replays', () => {
            seedClip({ ...savedClip, endBeat: 4 });

            const action = {
                type: 'trimClipEnd',
                payload: { clipId: CLIP_ID, newEndBeat: TRIPLET_LENGTH, expectedEndBeat: 4 },
            } as const;
            expect(
                handleTrimClipEnd.execute(action, {
                    actions: [action],
                    actionIndex: 0,
                    replaysRecordedHistory: true,
                })
            ).toEqual({ status: 'written' });

            expect(Object.hasOwn(readClip(), 'loopLength')).toBe(false);
        });
    });

    it('leaves a clip that does not loop with no length after a trim', async () => {
        seedClip({});
        const before = readClip();

        const action = { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: EXTENDED_END } } as const;
        const description = handleTrimClipEnd.describe(action);
        await run(action);

        expect(readClip()).toStrictEqual({ ...before, endBeat: EXTENDED_END });
        expect(description.inverseAction).toStrictEqual({
            type: 'trimClipEnd',
            payload: { clipId: CLIP_ID, newEndBeat: TRIPLET_LENGTH, expectedEndBeat: EXTENDED_END },
        });
        expect(description.redoAction).toStrictEqual({
            type: 'trimClipEnd',
            payload: { clipId: CLIP_ID, newEndBeat: EXTENDED_END, expectedEndBeat: TRIPLET_LENGTH },
        });
    });

    describe('a start trimmed by a whole loop', () => {
        const trimmedByOneLoop = { startBeat: 4, endBeat: 18, loopEnabled: true, loopLength: 4, loopOriginBeat: 4 };

        it('plays a note added where the piano roll still shows the loop', async () => {
            seedClip(trimmedByOneLoop);
            await run({ type: 'trimClipStart', payload: { clipId: CLIP_ID, newStartBeat: 8 } });
            expect(readClip().startBeat).toBe(8);
            const state = midiStore.value!;
            // The trim wrapped the offset to 0 and shifted the rows by -4, so the
            // anchored window now covers stored beats [-4, 0).
            const added = { id: 'note-added', pitch: 67, startBeat: -2, duration: 1 / 3, velocity: 80 };
            midiStore.set({
                ...state,
                notesByClipId: { [CLIP_ID]: [...state.notesByClipId[CLIP_ID]!, added] },
            });

            expectBeats(playedNoteBeats(), [8, 8 + 2 / 3, 10, 12, 12 + 2 / 3, 14, 16, 16 + 2 / 3]);
        });

        it('steps back and forward exactly', async () => {
            seedClip(trimmedByOneLoop);
            const before = readClip();
            const notesBefore = structuredClone(midiStore.value!.notesByClipId[CLIP_ID]);

            await run({ type: 'trimClipStart', payload: { clipId: CLIP_ID, newStartBeat: 8 } });
            const trimmed = readClip();
            const trimmedNotes = structuredClone(midiStore.value!.notesByClipId[CLIP_ID]);
            await stepBack();

            expect(readClip()).toStrictEqual(before);
            expect(midiStore.value!.notesByClipId[CLIP_ID]).toStrictEqual(notesBefore);

            await stepForward();

            expect(readClip()).toStrictEqual(trimmed);
            expect(midiStore.value!.notesByClipId[CLIP_ID]).toStrictEqual(trimmedNotes);
        });
    });

    describe('a clip saved looping with neither a length nor an anchor', () => {
        const saved = { startBeat: 8, endBeat: 12, loopEnabled: true };

        function seedSavedClip(): void {
            seedClip(saved);
            midiStore.set({
                ...midiStore.value!,
                notesByClipId: {
                    [CLIP_ID]: [0, 1, 2, 3].map((beat) => ({
                        id: `note-${String(beat)}`,
                        pitch: 60 + beat,
                        startBeat: beat,
                        duration: 0.5,
                        velocity: 80,
                    })),
                },
            });
        }

        it('keeps every note when its start is revealed after its end was dragged out', async () => {
            seedSavedClip();

            await trimEnd(16);
            expect(readClip()).toMatchObject({ loopLength: 4 });
            expect(Object.hasOwn(readClip(), 'loopOriginBeat')).toBe(false);
            await run({ type: 'trimClipStart', payload: { clipId: CLIP_ID, newStartBeat: 6 } });

            expectBeats(playedNoteBeats(), [6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
        });

        it('takes the length away on undo and writes it back on redo', async () => {
            seedSavedClip();
            const before = readClip();

            await trimEnd(16);
            const extended = readClip();
            await stepBack();

            expect(readClip()).toStrictEqual(before);

            await stepForward();

            expect(readClip()).toStrictEqual(extended);
        });
    });

    describe('a saved looped clip with a content offset, neither a length nor an anchor', () => {
        const saved = { startBeat: 8, endBeat: 12, loopEnabled: true };

        function seedOffsetClip(midiOffsetBeats: number): void {
            seedClip({ ...saved, midiOffsetBeats });
            midiStore.set({
                ...midiStore.value!,
                notesByClipId: {
                    [CLIP_ID]: [0, 1, 2, 3].map((beat) => ({
                        id: `note-${String(beat)}`,
                        pitch: 60 + beat,
                        startBeat: beat,
                        duration: 0.5,
                        velocity: 80,
                    })),
                },
            });
            flushAutomergeStorageWrites();
        }

        function heardNotes(): { pitch: number; beat: number }[] {
            const notes = midiStore.value?.notesByClipId[CLIP_ID] ?? [];
            return projectMidiClipPlayback({ notes, controlChanges: [], clip: readClip() })
                .notes.map((note) => ({ pitch: note.pitch, beat: note.startBeat }))
                .sort((left, right) => left.beat - right.beat);
        }

        it.each([
            { offset: 0, draggedEnd: 20 },
            { offset: 1, draggedEnd: 20 },
            { offset: 3, draggedEnd: 20 },
            { offset: 0, draggedEnd: 10 },
            { offset: 1, draggedEnd: 10 },
            { offset: 3, draggedEnd: 10 },
        ])(
            'plays each pass as before when offset $offset is end-dragged to beat $draggedEnd, and steps back exactly',
            async ({ offset, draggedEnd }) => {
                seedOffsetClip(offset);
                const before = readClip();
                const heardBefore = heardNotes();
                expect(heardBefore).toHaveLength(4);

                await trimEnd(draggedEnd);

                const passes = [0, 4, 8].flatMap((passBeats) =>
                    heardBefore.map(({ pitch, beat }) => ({ pitch, beat: beat + passBeats }))
                );
                expect(heardNotes()).toEqual(passes.filter((note) => note.beat < draggedEnd));

                await stepBack();

                expect(readClip()).toStrictEqual(before);
                expect(heardNotes()).toEqual(heardBefore);
            }
        );

        const trimStart = (newStartBeat: number) =>
            run({ type: 'trimClipStart', payload: { clipId: CLIP_ID, newStartBeat } });

        function storedRows() {
            return structuredClone(midiStore.value?.notesByClipId[CLIP_ID]);
        }

        it.each([
            { name: 'a loop of four beats', loop: 4, rows: [0, 1, 2, 3], newStart: 4 },
            { name: 'a loop of four beats, past a whole loop', loop: 4, rows: [0, 1, 2, 3], newStart: 1 },
            { name: 'a loop of eight thirds', loop: 8 / 3, rows: [0, 2 / 3, 4 / 3, 2], newStart: 4 },
        ])(
            'keeps every pitch when the start is revealed before the content, over $name',
            async ({ loop, rows, newStart }) => {
                seedClip({ ...saved, endBeat: saved.startBeat + loop, midiOffsetBeats: 1 });
                midiStore.set({
                    ...midiStore.value!,
                    notesByClipId: {
                        [CLIP_ID]: rows.map((startBeat, index) => ({
                            id: `note-${String(index)}`,
                            pitch: 60 + index,
                            startBeat,
                            duration: 0.25,
                            velocity: 80,
                        })),
                    },
                });
                flushAutomergeStorageWrites();
                const before = { clip: readClip(), rows: storedRows() };
                const heardBefore = heardNotes();
                expect(heardBefore).toHaveLength(4);
                await trimEnd(20);
                const extended = { clip: readClip(), rows: storedRows() };

                await trimStart(newStart);

                const expected = [-3, -2, -1, 0, 1, 2, 3, 4]
                    .flatMap((pass) => heardBefore.map(({ pitch, beat }) => ({ pitch, beat: beat + pass * loop })))
                    .filter((note) => note.beat >= newStart && note.beat < 20);
                const heard = heardNotes();
                expect(heard.map((note) => note.pitch)).toEqual(expected.map((note) => note.pitch));
                expectBeats(
                    heard.map((note) => note.beat),
                    expected.map((note) => note.beat)
                );
                const trimmed = { clip: readClip(), rows: storedRows() };

                await stepBack();
                expect({ clip: readClip(), rows: storedRows() }).toStrictEqual(extended);
                await stepBack();
                expect({ clip: readClip(), rows: storedRows() }).toStrictEqual(before);

                await stepForward();
                await stepForward();
                expect({ clip: readClip(), rows: storedRows() }).toStrictEqual(trimmed);
            }
        );

        it('keeps every row audible when a stored-loop clip with a negative offset is revealed left', async () => {
            seedClip({ startBeat: 8, endBeat: 20, loopEnabled: true, loopLength: 4, midiOffsetBeats: -1 });
            midiStore.set({
                ...midiStore.value!,
                notesByClipId: {
                    [CLIP_ID]: [0, 1, 2, 3].map((startBeat, index) => ({
                        id: `note-${String(index)}`,
                        pitch: 60 + index,
                        startBeat,
                        duration: 0.5,
                        velocity: 80,
                    })),
                },
            });
            flushAutomergeStorageWrites();
            const heardBefore = heardNotes();
            expect(heardBefore.length).toBeGreaterThanOrEqual(4);

            await trimStart(4);

            expect(readClip()).toMatchObject({ startBeat: 4, midiOffsetBeats: 3, loopOriginBeat: 9 });
            expect(heardNotes()).toEqual(expect.arrayContaining(heardBefore));
        });

        it('keeps the stored pre-offset row and every ordinary row sounding after a fresh leftward reveal', async () => {
            seedClip({ startBeat: 8, endBeat: 20, loopEnabled: true, loopLength: 4, midiOffsetBeats: 0 });
            midiStore.set({
                ...midiStore.value!,
                notesByClipId: {
                    [CLIP_ID]: [-0.02, 0, 1, 2, 3].map((startBeat, index) => ({
                        id: `note-${String(index)}`,
                        pitch: 60 + index,
                        startBeat,
                        duration: 0.5,
                        velocity: 80,
                    })),
                },
            });
            flushAutomergeStorageWrites();
            const before = { clip: readClip(), rows: storedRows() };
            const heardIds = () => {
                const notes = midiStore.value?.notesByClipId[CLIP_ID] ?? [];
                return projectMidiClipPlayback({ notes, controlChanges: [], clip: readClip() }).notes.map(
                    (note) => note.id
                );
            };
            const idsBefore = [...new Set(heardIds())].sort();
            expect(idsBefore).toEqual(['note-0', 'note-1', 'note-2', 'note-3', 'note-4']);

            await trimStart(4);

            expect([...new Set(heardIds())].sort()).toEqual(idsBefore);

            const trimmed = { clip: readClip(), rows: storedRows() };
            await stepBack();
            expect({ clip: readClip(), rows: storedRows() }).toStrictEqual(before);
            await stepForward();
            expect({ clip: readClip(), rows: storedRows() }).toStrictEqual(trimmed);
        });

        it('keeps an early downbeat on every pass when the end is dragged out', async () => {
            seedClip({ loopEnabled: true, startBeat: 0, endBeat: 4 });
            midiStore.set({
                ...midiStore.value!,
                notesByClipId: {
                    [CLIP_ID]: [-0.02, 1, 2, 3].map((startBeat, index) => ({
                        id: `note-${String(index)}`,
                        pitch: 60 + index,
                        startBeat,
                        duration: 0.5,
                        velocity: 80,
                    })),
                },
            });
            flushAutomergeStorageWrites();
            const before = readClip();
            const firstPass = heardNotes();
            expectBeats(
                firstPass.filter((note) => note.pitch === 60).map((note) => note.beat),
                [0, 3.98]
            );

            await trimEnd(12);

            const expected = [0, 4, 8].flatMap((passBeats) =>
                firstPass.map(({ pitch, beat }) => ({ pitch, beat: beat + passBeats }))
            );
            const heard = heardNotes();
            expect(heard.map((note) => note.pitch)).toEqual(expected.map((note) => note.pitch));
            expectBeats(
                heard.map((note) => note.beat),
                expected.map((note) => note.beat)
            );
            expect(Object.hasOwn(readClip(), 'loopOriginBeat')).toBe(false);
            const extended = readClip();

            await stepBack();
            expect(readClip()).toStrictEqual(before);

            await stepForward();
            expect(readClip()).toStrictEqual(extended);
        });

        it('keeps all four rows when a clip with no offset is end-dragged and then revealed to the left', async () => {
            seedOffsetClip(0);
            const before = { clip: readClip(), rows: storedRows() };
            const heardBefore = heardNotes();
            await trimEnd(20);
            const extended = { clip: readClip(), rows: storedRows() };

            await trimStart(4);

            expect(heardNotes()).toEqual(
                [-1, 0, 1, 2].flatMap((pass) =>
                    heardBefore.map(({ pitch, beat }) => ({ pitch, beat: beat + pass * 4 }))
                )
            );

            await stepBack();
            expect({ clip: readClip(), rows: storedRows() }).toStrictEqual(extended);
            await stepBack();
            expect({ clip: readClip(), rows: storedRows() }).toStrictEqual(before);
        });

        it('takes no anchor when the start is revealed no further than the content', async () => {
            seedOffsetClip(1);
            await trimEnd(20);
            const heardExtended = heardNotes();

            await trimStart(7.5);

            expect(Object.hasOwn(readClip(), 'loopOriginBeat')).toBe(false);
            expect(readClip().midiOffsetBeats).toBe(0.5);
            expect(heardNotes()).toEqual(heardExtended);
        });

        it('anchors a rightward trim at the old head minus the content phase so notes before the offset stay in the loop window', async () => {
            seedOffsetClip(1);
            await trimEnd(20);

            await trimStart(9);

            expect(readClip()).toMatchObject({ loopOriginBeat: 7, midiOffsetBeats: 2 });
        });
    });

    describe('a loop length set after the edit that stored one', () => {
        /** A hand or a collaborator sets another length, outside this undo history. */
        function setLengthElsewhere(loopLength: number): void {
            const state = trackStore.value!;
            trackStore.set({
                ...state,
                tracks: state.tracks.map((track) => ({
                    ...track,
                    clips: track.clips.map((clip) => (clip.id === CLIP_ID ? { ...clip, loopLength } : clip)),
                })),
            });
            flushAutomergeStorageWrites();
        }

        it.each([
            { name: 'turning the loop on', overrides: { endBeat: 4 }, edit: enableLoop },
            {
                name: 'turning the loop off',
                overrides: { endBeat: 4, loopEnabled: true, loopLength: 4 },
                edit: disableLoop,
            },
            { name: 'the first end trim', overrides: { endBeat: 4, loopEnabled: true }, edit: () => trimEnd(8) },
        ])('survives stepping back over $name, and forward again', async ({ overrides, edit }) => {
            seedClip(overrides);
            const before = readClip();
            await edit();
            const edited = readClip();
            setLengthElsewhere(2);

            await stepBack();

            expect(readClip().loopLength).toBe(2);
            expect(readClip().loopEnabled).toBe(before.loopEnabled);
            expect(readClip().endBeat).toBe(before.endBeat);

            await stepForward();

            expect(readClip().loopLength).toBe(2);
            expect(readClip().loopEnabled).toBe(edited.loopEnabled);
            expect(readClip().endBeat).toBe(edited.endBeat);
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        });

        it('restores an end-trim anchor independently of a later loop-length change', async () => {
            seedClip({ type: 'audio', audioBufferId: 'buffer-1', endBeat: 4, loopEnabled: true });
            await trimEnd(8);
            const trimmed = readClip();
            expect(trimmed).toMatchObject({ loopLength: 4, loopOriginBeat: 0 });
            setLengthElsewhere(2);

            await stepBack();

            const undone = readClip();
            expect(undone.loopLength).toBe(2);
            expect(undone.endBeat).toBe(4);
            expect(Object.hasOwn(undone, 'loopOriginBeat')).toBe(false);

            await stepForward();

            const redone = readClip();
            expect(redone.loopLength).toBe(2);
            expect(redone.endBeat).toBe(8);
            expect(redone.loopOriginBeat).toBe(0);
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        });
    });

    describe('stretching an extended loop', () => {
        async function extendAudio(overrides: Partial<Clip> = {}): Promise<Clip> {
            seedClip({ type: 'audio', audioBufferId: 'buffer-1', stretchMode: 'repitch', ...overrides });
            await enableLoop();
            await trimEnd(EXTENDED_END);
            return readClip();
        }

        it.each([
            { name: 'a repitch ratio', action: { type: 'setClipStretchRatio' as const, ratio: 0.5 }, factor: 2 },
            { name: 'fit to beats', action: { type: 'fitClipToBeats' as const, targetBeats: 9 }, factor: 2 },
        ])('keeps the passes and the content through $name', async ({ action, factor }) => {
            const extended = await extendAudio();

            if (action.type === 'setClipStretchRatio') {
                await run({ type: action.type, payload: { clipId: CLIP_ID, ratio: action.ratio } });
            } else {
                await run({ type: action.type, payload: { clipId: CLIP_ID, targetBeats: action.targetBeats } });
            }
            const stretched = readClip();

            expect(stretched.endBeat).toBeCloseTo(EXTENDED_END * factor, 9);
            expect(stretched.loopLength).toBeCloseTo(TRIPLET_LENGTH * factor, 9);
            expectPasses(4, (TRIPLET_LENGTH * factor) / 2, ((EXTENDED_END - 3 * TRIPLET_LENGTH) * factor) / 2);

            await stepBack();
            expect(readClip()).toStrictEqual(extended);
            await stepForward();
            expect(readClip()).toStrictEqual(stretched);
        });

        it('keeps the captured source head and loop region when a beat-offset-only loop stretches, and restores its original absence on undo', async () => {
            seedClip({
                type: 'audio',
                audioBufferId: 'buffer-1',
                startBeat: 5,
                endBeat: 9,
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 0,
                audioOffsetBeats: 1,
                stretchMode: 'timestretch',
                stretchRatio: 1,
            });
            const before = readClip();
            const sourceBefore = captureAudioSourceState(before, 4, 120);
            expect(sourceBefore).toEqual({
                audioOffsetSeconds: -1.5,
                audioUnwrappedOffsetSeconds: 0.5,
                audioLoopStartSeconds: -2,
                audioLoopPassEntrySeconds: -1.5,
                audioLoopPassOriginBeat: 5,
            });

            await run({ type: 'setClipStretchRatio', payload: { clipId: CLIP_ID, ratio: 2 } });

            const stretched = readClip();
            expect(stretched.loopLength).toBeCloseTo(2, 9);
            expect(stretched.loopOriginBeat).toBeCloseTo(2.5, 9);
            expect(stretched.audioOffsetSeconds).toBeCloseTo(-1.5, 9);
            expect(stretched.audioUnwrappedOffsetSeconds).toBeCloseTo(0.5, 9);
            expect(stretched.audioLoopStartSeconds).toBeCloseTo(-2, 9);
            expect(stretched.audioLoopPassEntrySeconds).toBeCloseTo(-1.5, 9);
            expect(stretched.audioLoopPassOriginBeat).toBeCloseTo(5, 9);
            expect(captureAudioSourceState(stretched, stretched.loopLength!, 120)).toEqual(sourceBefore);

            await stepBack();
            expect(readClip()).toStrictEqual(before);
            await stepForward();
            expect(readClip()).toStrictEqual(stretched);
        });

        it.each([
            { name: 'shorter', targetBeats: 2.25, noteCount: 4 },
            { name: 'longer', targetBeats: 9, noteCount: 14 },
        ])('fits a MIDI loop $name by repeating the same content', async ({ targetBeats, noteCount }) => {
            seedClip({});
            await enableLoop();
            await trimEnd(EXTENDED_END);
            const extended = readClip();

            await run({ type: 'fitClipToBeats', payload: { clipId: CLIP_ID, targetBeats } });
            const fitted = readClip();

            expect(fitted.endBeat).toBe(targetBeats);
            expect(fitted.loopLength).toBe(TRIPLET_LENGTH);
            // Two notes to a pass, at its start and halfway through it.
            expectBeats(
                playedNoteBeats(),
                Array.from({ length: noteCount }, (_, index) => (index * TRIPLET_LENGTH) / 2)
            );

            await stepBack();
            expect(readClip()).toStrictEqual(extended);
            await stepForward();
            expect(readClip()).toStrictEqual(fitted);
        });

        it('keeps the length of audio that does not stretch', async () => {
            const extended = await extendAudio({ stretchMode: undefined });

            await run({ type: 'fitClipToBeats', payload: { clipId: CLIP_ID, targetBeats: 9 } });

            expect(readClip().loopLength).toBe(TRIPLET_LENGTH);
            await stepBack();
            expect(readClip()).toStrictEqual(extended);
        });

        it('keeps the pass grid of a head trimmed off the loop', async () => {
            await extendAudio();
            await run({ type: 'trimClipStart', payload: { clipId: CLIP_ID, newStartBeat: 0.5 } });
            const trimmed = readClip();
            const passesBefore = exportedAudioPasses();
            // Three clip-long passes from the new head, each split where the trimmed loop wraps.
            expect(passesBefore).toHaveLength(6);

            await run({ type: 'setClipStretchRatio', payload: { clipId: CLIP_ID, ratio: 0.5 } });

            const passesAfter = exportedAudioPasses();
            expect(passesAfter).toHaveLength(passesBefore.length);
            for (const [index, pass] of passesAfter.entries()) {
                const before = passesBefore[index]!;
                // The clip start stays at beat 0.5 (0.25 s); every seam moves twice as far from it.
                expect(pass.startSec - 0.25).toBeCloseTo((before.startSec - 0.25) * 2, 9);
                expect(pass.playDuration).toBeCloseTo(before.playDuration * 2, 9);
                expect(pass.bufferOffsetSec).toBeCloseTo(before.bufferOffsetSec, 9);
            }

            const stretched = readClip();
            expect(stretched.audioLoopPassOriginBeat).toBeCloseTo(
                0.5 + (trimmed.audioLoopPassOriginBeat! - 0.5) * 2,
                9
            );

            await stepBack();
            expect(readClip()).toStrictEqual(trimmed);
            await stepForward();
            expect(readClip()).toStrictEqual(stretched);
        });

        it('keeps the passes through a timestretch fit', async () => {
            const extended = await extendAudio({ stretchMode: 'timestretch' });

            await run({ type: 'fitClipToBeats', payload: { clipId: CLIP_ID, targetBeats: 9 } });

            expect(readClip().loopLength).toBeCloseTo(TRIPLET_LENGTH * 2, 9);
            await stepBack();
            expect(readClip()).toStrictEqual(extended);
        });

        it('scales the loop when a timestretch ratio changes only the source rate', async () => {
            const extended = await extendAudio({ stretchMode: 'timestretch' });

            await run({ type: 'setClipStretchRatio', payload: { clipId: CLIP_ID, ratio: 0.5 } });

            const stretched = readClip();
            expect(stretched.endBeat).toBeCloseTo(EXTENDED_END, 9);
            expect(stretched.loopLength).toBeCloseTo(TRIPLET_LENGTH * 2, 9);
            expectPasses(2, (TRIPLET_LENGTH * 2) / 2, (EXTENDED_END - TRIPLET_LENGTH * 2) / 2);
            await stepBack();
            expect(readClip()).toStrictEqual(extended);
            await stepForward();
            expect(readClip()).toStrictEqual(stretched);
        });

        it('scales the loop when a retained ratio starts stretching the audio', async () => {
            const extended = await extendAudio({ stretchMode: 'off', stretchRatio: 2 });

            await run({ type: 'setClipStretchMode', payload: { clipId: CLIP_ID, mode: 'timestretch' } });

            const stretched = readClip();
            expect(stretched.endBeat).toBeCloseTo(EXTENDED_END, 9);
            expect(stretched.loopLength).toBeCloseTo(TRIPLET_LENGTH / 2, 9);
            expectPasses(7, TRIPLET_LENGTH / 2 / 2, (EXTENDED_END - 6 * (TRIPLET_LENGTH / 2)) / 2);
            await stepBack();
            expect(readClip()).toStrictEqual(extended);
            await stepForward();
            expect(readClip()).toStrictEqual(stretched);
        });

        it('scales a loop-off pass grid so re-enabling keeps the seams', async () => {
            await extendAudio();
            await run({ type: 'trimClipStart', payload: { clipId: CLIP_ID, newStartBeat: 0.5 } });
            const looped = readClip();
            const passesBefore = exportedAudioPasses();
            expect(passesBefore).toHaveLength(6);

            await disableLoop();
            await run({ type: 'setClipStretchRatio', payload: { clipId: CLIP_ID, ratio: 0.5 } });

            const stretchedOff = readClip();
            expect(stretchedOff.loopLength).toBeCloseTo(TRIPLET_LENGTH * 2, 9);
            expect(stretchedOff.audioLoopPassOriginBeat).toBeCloseTo(
                0.5 + (looped.audioLoopPassOriginBeat! - 0.5) * 2,
                9
            );

            await enableLoop();
            const reenabled = readClip();
            expect(reenabled.loopOriginBeat).toBeCloseTo(0.5, 9);
            const passesAfter = exportedAudioPasses();
            expect(passesAfter).toHaveLength(passesBefore.length);
            // Re-enabling restamps the loop anchor at the head, so its seams restart there.
            for (const [index, pass] of passesAfter.entries()) {
                const before = passesBefore[index]!;
                expect(pass.startSec - 0.25).toBeCloseTo((before.startSec - 0.25) * 2, 9);
                expect(pass.playDuration).toBeCloseTo(before.playDuration * 2, 9);
            }
        });

        it.each([
            { name: 'a repitch ratio', action: { type: 'setClipStretchRatio' as const, ratio: 0.5 } },
            { name: 'fit to beats', action: { type: 'fitClipToBeats' as const, targetBeats: 9 } },
        ])(
            'restores stretch geometry through $name while an independent loop length stays changed',
            async ({ action }) => {
                const extended = await extendAudio();
                if (action.type === 'setClipStretchRatio') {
                    await run({ type: action.type, payload: { clipId: CLIP_ID, ratio: action.ratio } });
                } else {
                    await run({ type: action.type, payload: { clipId: CLIP_ID, targetBeats: action.targetBeats } });
                }
                const stretched = readClip();
                const state = trackStore.value!;
                trackStore.set({
                    ...state,
                    tracks: state.tracks.map((track) => ({
                        ...track,
                        clips: track.clips.map((clip) => ({ ...clip, loopLength: 1 })),
                    })),
                });
                flushAutomergeStorageWrites();

                await stepBack();
                expect(readClip()).toStrictEqual({ ...extended, loopLength: 1 });

                await stepForward();
                expect(readClip()).toStrictEqual({ ...stretched, loopLength: 1 });
                expect(mocks.notifyUser).not.toHaveBeenCalled();
            }
        );

        it('steps back over a stretch after a move brought its anchor back a rounding step off', async () => {
            const start = 2 / 3;
            seedClip({
                type: 'audio',
                audioBufferId: 'buffer-1',
                stretchMode: 'repitch',
                startBeat: start,
                endBeat: start + TRIPLET_LENGTH,
            });
            await enableLoop();
            await trimEnd(start + EXTENDED_END);
            await run({ type: 'trimClipStart', payload: { clipId: CLIP_ID, newStartBeat: 1 } });
            const trimmed = readClip();
            await run({ type: 'setClipStretchRatio', payload: { clipId: CLIP_ID, ratio: 0.5 } });
            const stretchedAnchorBeat = readClip().loopOriginBeat;
            await run({ type: 'moveClip', payload: { clipId: CLIP_ID, trackId: 'track-1', startBeat: 3 } });

            await stepBack();
            // The premise: the move's undo does not bring the anchor back to the exact bit.
            expect(readClip().loopOriginBeat).not.toBe(stretchedAnchorBeat);
            await stepBack();

            expect(readClip().stretchRatio).toBe(trimmed.stretchRatio);
            expect(readClip().endBeat).toBe(trimmed.endBeat);
            expect(readClip().loopOriginBeat).toBe(trimmed.loopOriginBeat);
        });
    });
});
