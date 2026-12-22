/**
 * A drag preview of a looped clip draws what the release will play. Each case drives the hook over
 * the real stores and handlers, draws the previewed clip from the render model, releases, and reads
 * the committed clip through playback's own projection. Only the pointer hit tests and the grid are
 * doubled.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, resetActionReplayAuthority, setActionHistoryMetadataPort } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { projectMidiClipPlayback } from '#/modules/MIDI/useCases';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { forEachMidiNoteRect, resolveMidiPitchWindow } from '../../../models/InlineMidiGeometry';
import { type ClipRenderModel } from '../../../models/TimelineRenderModel';
import { type Clip } from '../../../models/Track';
import { clipDragPreviewRef } from '../../../stores/clipDragPreviewRef';
import { clipSelectionStore, defaultClipSelectionState } from '../../../stores/clipSelectionStore';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { timelineViewStore } from '../../../stores/timelineViewStore';
import { trackStore } from '../../../stores/trackStore';
import { buildTimelineRenderModel } from '../../../useCases/buildTimelineRenderModel';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { loopMarkerBeats } from '../../renderers/__tests__/loopMarkerBeats';
import { useTimelineInteractions } from '../useTimelineInteractions';

type Edge = 'left' | 'right' | 'body';

const mocks = vi.hoisted(() => ({
    hit: { trackId: 'track-1', clipId: 'clip-a' },
    edge: 'body' as 'left' | 'right' | 'body',
    notifyUser: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('../../../useCases/timelineInteractions/hitTestClip/hitTestClip', () => ({
    hitTestClip: () => ({ ...mocks.hit }),
}));
vi.mock('../../../useCases/timelineInteractions/hitTestClipEdge', () => ({
    hitTestClipEdge: () => ({ ...mocks.hit, edge: mocks.edge }),
}));
vi.mock('../../../useCases/timelineInteractions/snapToGrid', () => ({ snapToGrid: (beat: number) => beat }));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const PIXELS_PER_BEAT = 100;
/** A pointer height inside the first track's row. */
const ROW_Y = 10;
const THIRD = 1 / 3;

type Seed = Partial<Clip> & { id: string; rows: number[] };
type Heard = { pitch: number; beat: number };
type Pointer = { altKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean };

function seed(...clips: Seed[]): void {
    const seeded = clips.map(({ rows: _rows, ...overrides }) =>
        ClipDummy.create({ name: overrides.id, trackId: 'track-1', type: 'midi', loopEnabled: true, ...overrides })
    );
    const kind = seeded[0]?.type ?? 'midi';
    const track = TrackDummy.create({ id: 'track-1', name: 'Keys', kind, clips: seeded });
    trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    midiStore.set({
        probabilitySeed: 1,
        notesByClipId: Object.fromEntries(
            clips.map(({ id, rows }) => [
                id,
                rows.map((startBeat, index) => ({
                    id: `${id}-note-${index}`,
                    pitch: 60 + index,
                    startBeat,
                    duration: 0.25,
                    velocity: 80,
                })),
            ])
        ),
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    flushAutomergeStorageWrites();
}

function clips(): Clip[] {
    return trackStore.value?.tracks.flatMap((track) => track.clips) ?? [];
}

function readClip(id: string): Clip {
    const clip = clips().find((candidate) => candidate.id === id);
    if (!clip) {
        throw new Error(`Expected clip ${id}`);
    }
    return clip;
}

function renderedClip(id: string): ClipRenderModel {
    const clip = buildTimelineRenderModel()
        .tracks.flatMap((track) => track.clips)
        .find((candidate) => candidate.id === id);
    if (!clip) {
        throw new Error(`Expected a rendered clip ${id}`);
    }
    return clip;
}

function inTimeOrder(heard: Heard[]): Heard[] {
    return heard.sort((left, right) => left.beat - right.beat || left.pitch - right.pitch);
}

/** The note bars the timeline draws for a clip, at their arrangement beats. */
function drawnNotes(clip: ClipRenderModel): Heard[] {
    const width = (clip.endBeat - clip.startBeat) * PIXELS_PER_BEAT;
    const frame = { x: 0, width, contentTop: 0, contentHeight: 100 };
    const drawn: Heard[] = [];
    forEachMidiNoteRect(
        clip,
        frame,
        resolveMidiPitchWindow(clip.midiNotes, false, frame.contentHeight),
        { inline: false },
        (note, x) => drawn.push({ pitch: note.pitch, beat: clip.startBeat + x / PIXELS_PER_BEAT })
    );
    return inTimeOrder(drawn);
}

function playedNotes(id: string): Heard[] {
    const notes = midiStore.value?.notesByClipId[id] ?? [];
    const { notes: played } = projectMidiClipPlayback({ notes, controlChanges: [], clip: readClip(id) });
    return inTimeOrder(played.map((note) => ({ pitch: note.pitch, beat: note.startBeat })));
}

function expectSameNotes(drawn: Heard[], played: Heard[]): void {
    expect(played.length).toBeGreaterThan(0);
    expect(drawn.map((note) => note.pitch)).toEqual(played.map((note) => note.pitch));
    for (const [index, note] of played.entries()) {
        expect(drawn[index]?.beat).toBeCloseTo(note.beat, 9);
    }
}

function expectSameBeats(actual: number[], expected: number[]): void {
    expect(actual).toHaveLength(expected.length);
    for (const [index, beat] of expected.entries()) {
        expect(actual[index]).toBeCloseTo(beat, 9);
    }
}

function Timeline() {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const timeline = useTimelineInteractions(canvasRef);
    return (
        <canvas
            data-testid="timeline"
            ref={canvasRef}
            onMouseDown={timeline.handleMouseDown}
            onMouseMove={timeline.handleMouseMove}
            onMouseUp={timeline.handleMouseUp}
        />
    );
}

/** Presses at `fromBeat`, drags to `toBeat` and leaves the button down. */
function drag(fromBeat: number, toBeat: number, pointer: Pointer = {}, edge: Edge = 'body') {
    mocks.edge = edge;
    render(<Timeline />);
    const canvas = screen.getByTestId('timeline');
    const at = (beat: number) => ({ button: 0, clientX: beat * PIXELS_PER_BEAT, clientY: ROW_Y, ...pointer });
    fireEvent.mouseDown(canvas, at(fromBeat));
    fireEvent.mouseMove(canvas, at(toBeat));
    return { release: () => fireEvent.mouseUp(canvas, at(toBeat)) };
}

/** Releases, and waits for the dispatched edit to reach the store. */
async function releaseAndCommit(gesture: { release: () => void }, committed: () => void): Promise<void> {
    gesture.release();
    await vi.waitFor(committed);
    flushAutomergeStorageWrites();
    expect(mocks.notifyUser).not.toHaveBeenCalled();
}

const fourBeatLoop = { id: 'clip-a', startBeat: 8, endBeat: 16, loopLength: 4, rows: [0, 1, 2, 3] };
const tripletLoop = { id: 'clip-a', startBeat: 8, endBeat: 12, loopLength: 4 * THIRD, rows: [0, THIRD, 2 * THIRD] };

describe('a drag preview of a looped clip', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('loop drag preview');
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
        mocks.hit = { trackId: 'track-1', clipId: 'clip-a' };
        transportStore.set(defaultTransportState);
        tempoMapStore.set({ changes: [] });
        clipSelectionStore.set(defaultClipSelectionState);
        timelineViewStore.set({ scrollX: 0, scrollY: 0, pixelsPerBeat: PIXELS_PER_BEAT, autoScrollEnabled: false });
        clipDragPreviewRef.current = null;
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        cleanup();
        clipDragPreviewRef.current = null;
        clearHandlerRegistry();
        removeCrdtDoc('root');
    });

    describe.each([
        { name: 'two loops on', clip: { ...fourBeatLoop, loopOriginBeat: 8 }, delta: 8 },
        { name: 'one beat on', clip: { ...fourBeatLoop, loopOriginBeat: 8 }, delta: 1 },
        { name: 'half a beat on', clip: { ...fourBeatLoop, loopOriginBeat: 8 }, delta: 0.5 },
        { name: 'three beats back', clip: { ...fourBeatLoop, loopOriginBeat: 8 }, delta: -3 },
        { name: 'with no anchor', clip: fourBeatLoop, delta: 1 },
        { name: 'on a loop of four thirds', clip: { ...tripletLoop, loopOriginBeat: 8 }, delta: 0.5 },
    ])('moved $name', ({ clip, delta }) => {
        it('draws the notes and loop lines the move commits', async () => {
            seed(clip);

            const gesture = drag(clip.startBeat + 1, clip.startBeat + 1 + delta);
            const preview = renderedClip('clip-a');
            const previewNotes = drawnNotes(preview);
            const previewLines = loopMarkerBeats(preview);
            await releaseAndCommit(gesture, () => expect(readClip('clip-a').startBeat).toBe(clip.startBeat + delta));

            expectSameNotes(previewNotes, playedNotes('clip-a'));
            expectSameBeats(previewLines, loopMarkerBeats(renderedClip('clip-a')));
        });

        it('draws the notes and loop lines the Alt-drag copy commits', async () => {
            seed(clip);

            const gesture = drag(clip.startBeat + 1, clip.startBeat + 1 + delta, { altKey: true });
            const preview = renderedClip('clip-a');
            const previewNotes = drawnNotes(preview);
            const previewLines = loopMarkerBeats(preview);
            await releaseAndCommit(gesture, () => expect(clips()).toHaveLength(2));
            const copy = clips().find((candidate) => candidate.id !== 'clip-a')!;

            expectSameNotes(previewNotes, playedNotes(copy.id));
            expectSameBeats(previewLines, loopMarkerBeats(renderedClip(copy.id)));
        });
    });

    it('draws a moved audio clip with its loop lines where the move commits them', async () => {
        seed({ ...fourBeatLoop, loopOriginBeat: 8, type: 'audio', audioBufferId: 'buffer-1', rows: [] });

        const gesture = drag(9, 10);
        const previewLines = loopMarkerBeats(renderedClip('clip-a'));
        await releaseAndCommit(gesture, () => expect(readClip('clip-a').startBeat).toBe(9));

        expect(previewLines).toEqual([13]);
        expect(loopMarkerBeats(renderedClip('clip-a'))).toEqual([13]);
    });

    it('draws every clip of a group move where it commits', async () => {
        seed(
            { ...fourBeatLoop, loopOriginBeat: 8 },
            { ...fourBeatLoop, id: 'clip-b', startBeat: 24, endBeat: 32, loopOriginBeat: 24 }
        );
        clipSelectionStore.set({
            selectedClipId: 'clip-a',
            selectedClipIds: ['clip-a', 'clip-b'],
            marqueeSelection: null,
        });

        const gesture = drag(9, 10);
        const previews = ['clip-a', 'clip-b'].map((id) => {
            const preview = renderedClip(id);
            return { id, notes: drawnNotes(preview), lines: loopMarkerBeats(preview) };
        });
        await releaseAndCommit(gesture, () => expect(readClip('clip-b').startBeat).toBe(25));

        for (const preview of previews) {
            expectSameNotes(preview.notes, playedNotes(preview.id));
            expectSameBeats(preview.lines, loopMarkerBeats(renderedClip(preview.id)));
        }
    });

    it.each([
        { name: 'more than a loop on', clip: { ...fourBeatLoop, loopOriginBeat: 8 }, slip: 5, stored: 1 },
        { name: 'one beat on', clip: { ...fourBeatLoop, loopOriginBeat: 8 }, slip: 1, stored: 1 },
        { name: 'half a beat on', clip: { ...fourBeatLoop, loopOriginBeat: 8 }, slip: 0.5, stored: 0.5 },
        { name: 'one beat back', clip: { ...fourBeatLoop, loopOriginBeat: 8 }, slip: -1, stored: 3 },
        // The offset starts past the loop, so the notes still play after sliding back over it.
        {
            name: 'more than a loop back',
            clip: { ...fourBeatLoop, loopOriginBeat: 8, midiOffsetBeats: 5 },
            slip: -5,
            stored: 4,
        },
        {
            name: 'on from a start trimmed by a whole loop',
            clip: { ...fourBeatLoop, loopOriginBeat: 4, midiOffsetBeats: 4, rows: [4, 5, 6, 7] },
            slip: 5,
            stored: 5,
        },
        {
            name: 'past a loop of four thirds',
            clip: { ...tripletLoop, loopOriginBeat: 8 },
            slip: 5 * THIRD,
            stored: THIRD,
        },
    ])('slipped $name draws what the release plays', async ({ clip, slip, stored }) => {
        seed(clip);

        const gesture = drag(9, 9 + slip, { ctrlKey: true, shiftKey: true });
        const previewNotes = drawnNotes(renderedClip('clip-a'));
        await releaseAndCommit(gesture, () => expect(readClip('clip-a').midiOffsetBeats).toBeCloseTo(stored, 9));

        expectSameNotes(previewNotes, playedNotes('clip-a'));
    });

    // The commit anchors a looped clip with no anchor on its old head, so the passes stay put.
    it.each([2, 5])('start-trimmed to beat %s with no anchor draws what the release plays', async (newStart) => {
        seed({ id: 'clip-a', startBeat: 0, endBeat: 16, loopLength: 4, rows: [0, 1, 2, 3] });

        const gesture = drag(0, newStart, {}, 'left');
        const preview = renderedClip('clip-a');
        const previewNotes = drawnNotes(preview);
        const previewLines = loopMarkerBeats(preview);
        await releaseAndCommit(gesture, () => expect(readClip('clip-a').startBeat).toBe(newStart));

        expectSameNotes(previewNotes, playedNotes('clip-a'));
        expectSameBeats(previewLines, loopMarkerBeats(renderedClip('clip-a')));
    });

    it.each([
        { loop: 4, newStart: 4 },
        { loop: 4, newStart: 1 },
        { loop: 8 * THIRD, newStart: 4 },
    ])(
        'start-revealed to beat $newStart before its content, on a loop of $loop, draws what the release plays',
        async ({ loop, newStart }) => {
            seed({
                id: 'clip-a',
                startBeat: 8,
                endBeat: 20,
                loopLength: loop,
                midiOffsetBeats: 1,
                rows: [0, loop / 4, loop / 2, (3 * loop) / 4],
            });

            const gesture = drag(8, newStart, {}, 'left');
            const preview = renderedClip('clip-a');
            const previewNotes = drawnNotes(preview);
            const previewLines = loopMarkerBeats(preview);
            await releaseAndCommit(gesture, () => expect(readClip('clip-a').startBeat).toBe(newStart));

            expect(new Set(previewNotes.map((note) => note.pitch)).size).toBe(4);
            expectSameNotes(previewNotes, playedNotes('clip-a'));
            expectSameBeats(previewLines, loopMarkerBeats(renderedClip('clip-a')));
        }
    );

    it.each([
        { offset: 0, newEnd: 20 },
        { offset: 1, newEnd: 20 },
        { offset: 3, newEnd: 20 },
        { offset: 1, newEnd: 10 },
    ])(
        'end-dragged to beat $newEnd with no stored length and content offset $offset draws what it commits',
        async ({ offset, newEnd }) => {
            seed({ id: 'clip-a', startBeat: 8, endBeat: 12, midiOffsetBeats: offset, rows: [0, 1, 2, 3] });

            const gesture = drag(12, newEnd, {}, 'right');
            const preview = renderedClip('clip-a');
            const previewNotes = drawnNotes(preview);
            const previewLines = loopMarkerBeats(preview);
            await releaseAndCommit(gesture, () => expect(readClip('clip-a').endBeat).toBe(newEnd));

            expectSameNotes(previewNotes, playedNotes('clip-a'));
            expectSameBeats(previewLines, loopMarkerBeats(renderedClip('clip-a')));
        }
    );
});
