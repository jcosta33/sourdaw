import { type ReactElement, useEffect, useRef } from 'react';

import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { executeAppActionBatch, executeUserAppAction } from '#/modules/Command/useCases';
import { playheadPositionRef } from '#/modules/Transport/stores';

import { ROW_HEIGHT } from '../../helpers/pianoRollConstants';
import { createPianoRollPointedSignal } from '../../helpers/pianoRollPointedSignal';
import { drawActiveNotes } from '../../renderers/pianoRoll/noteRenderer';
import {
    cellStartAtPointer,
    createDragState,
    createInteractionContext,
    resolveInteractionTargets,
    snapToGrid,
} from '../pianoRollInteractions/interactionModel';
import { handleDrawPointerMove } from '../pianoRollInteractions/paintGestures';
import { usePianoRollInteractions } from '../usePianoRollInteractions';

const mocks = vi.hoisted(() => {
    let idCounter = 0;
    return {
        nextId: (): string => `gen-${++idCounter}`,
        previewEngine: null as ReturnType<typeof import('#/modules/AudioEngine/useCases').createAudioEngine> | null,
        playAuditionNote: vi.fn(),
        auditionStop: vi.fn(),
        pushUndoEntry: vi.fn(),
        addMidiNote: vi.fn(),
        batchAddMidiNotes: vi.fn(),
        getNotesForClip: vi.fn(),
        removeMidiNote: vi.fn(),
        moveMidiNote: vi.fn(),
        removeNotesByIds: vi.fn(),
        replaceMidiNotesIfUnchanged: vi.fn(),
        restoreMidiNoteMembershipIfUnchanged: vi.fn(),
        resizeMidiNote: vi.fn(),
        setNoteVelocity: vi.fn(),
        setNotesForClip: vi.fn(),
        stampChord: vi.fn(),
        joinNotes: vi.fn(),
        legatoNotes: vi.fn(),
        splitNoteAtBeat: vi.fn(),
        stepRecordAdvance: vi.fn(),
        stepRecordRetreat: vi.fn(),
        stepRecordStepUp: vi.fn(),
        stepRecordStepDown: vi.fn(),
        stepRecordNoteOn: vi.fn(),
        stepRecordNoteOff: vi.fn(),
        getTransportState: vi.fn(),
        captureGestureBeat: vi.fn(() => 0),
        stepRecordState: { currentPitch: 62 },
        preferencesState: null as { defaultVelocity: number } | null,
        trackState: {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'midi',
                    clips: [{ id: 'clip-1', type: 'midi', startBeat: 0, endBeat: 64 }],
                },
                {
                    id: 'track-2',
                    kind: 'midi',
                    clips: [{ id: 'clip-2', type: 'midi', startBeat: 0, endBeat: 64 }],
                },
            ],
        },
    };
});

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: {
        get value() {
            return mocks.trackState;
        },
    },
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    actual.registerAudioEngine(actual.createAudioEngine());
    mocks.previewEngine = actual.readAudioEngine();
    return {
        beginAudioPreviewIntent: () => {
            if (mocks.previewEngine === null) {
                throw new Error('Missing actual hover registry.');
            }
            return mocks.previewEngine.beginAudioPreviewIntent();
        },
        playAuditionNote: mocks.playAuditionNote,
    };
});

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
    executeAppActionBatch: vi.fn().mockResolvedValue({ status: 'committed', actions: [] }),
    pushUndoEntry: mocks.pushUndoEntry,
}));

vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    isFrozenMidiTakeSource: vi.fn(() => {
        throw new Error('Frozen MIDI take source is outside this piano roll fixture');
    }),
    projectFrozenMidiTakeWindow: vi.fn(() => {
        throw new Error('Frozen MIDI take projection is outside this piano roll fixture');
    }),
    stepRecordStore: {
        get value() {
            return mocks.stepRecordState;
        },
    },
}));

vi.mock('#/modules/MIDI/useCases', () => ({
    projectMidiClipWindow: vi.fn(() => {
        throw new Error('MIDI clip projection is outside this piano roll fixture');
    }),
    sliceMidiTakeNoteForEdit: (note: Note, extent: { fromOffset: number; duration: number }) => ({
        ...note,
        startBeat: note.startBeat + extent.fromOffset,
        duration: extent.duration,
    }),
    addMidiNote: mocks.addMidiNote,
    batchAddMidiNotes: mocks.batchAddMidiNotes,
    getNotesForClip: mocks.getNotesForClip,
    removeMidiNote: mocks.removeMidiNote,
    moveMidiNote: mocks.moveMidiNote,
    removeNotesByIds: mocks.removeNotesByIds,
    replaceMidiNotesIfUnchanged: mocks.replaceMidiNotesIfUnchanged,
    restoreMidiNoteMembershipIfUnchanged: mocks.restoreMidiNoteMembershipIfUnchanged,
    resizeMidiNote: mocks.resizeMidiNote,
    setNoteVelocity: mocks.setNoteVelocity,
    setNotesForClip: mocks.setNotesForClip,
    stampChord: mocks.stampChord,
    joinNotes: mocks.joinNotes,
    legatoNotes: mocks.legatoNotes,
    splitNoteAtBeat: mocks.splitNoteAtBeat,
    stepRecordAdvance: mocks.stepRecordAdvance,
    stepRecordRetreat: mocks.stepRecordRetreat,
    stepRecordStepUp: mocks.stepRecordStepUp,
    stepRecordStepDown: mocks.stepRecordStepDown,
    stepRecordNoteOn: mocks.stepRecordNoteOn,
    stepRecordNoteOff: mocks.stepRecordNoteOff,
}));

vi.mock('#/modules/Preferences/stores', () => ({
    preferencesStore: {
        get value() {
            return mocks.preferencesState;
        },
    },
}));

/**
 * Default Velocity preference every creation spec asserts against. Deliberately
 * not 100 — the value the note-creation paths used to hard-code — so a
 * regression to that constant fails these specs instead of passing silently.
 */
const PREFERRED_DEFAULT_VELOCITY = 87;

vi.mock('#/modules/Transport/useCases', () => ({
    preferencesSeededTransportState: vi.fn(),
    getTransportState: mocks.getTransportState,
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    captureGestureBeat: mocks.captureGestureBeat,
}));

type HookArgs = Parameters<typeof usePianoRollInteractions>[0];
type Handlers = ReturnType<typeof usePianoRollInteractions>;
type HarnessArgs = Omit<HookArgs, 'canvasRef'>;
type Note = HookArgs['notes'][number];

// ── Geometry (chromatic scale, unfolded) ─────────────────────────────────
// getVisiblePitches yields pitches 127 → 0 top-to-bottom, ROW_HEIGHT = 16,
// RULER_HEIGHT = 18. Fixture beatWidth = 40, gridSnap = 1.
const ROW = 16;
const RULER = 18;
const BEAT_W = 40;
/** PITCH_RAIL_WIDTH — where the sticky canvas's left edge sits on screen. */
const PITCH_RAIL_W = 66;

/** clientY at the vertical middle of the row for a pitch. */
const yForPitch = (pitch: number): number => RULER + (127 - pitch) * ROW + 8;

const makeNote = (id: string, pitch: number, startBeat: number, duration: number, velocity = 100): Note => ({
    id,
    pitch,
    startBeat,
    duration,
    velocity,
});

/** Every optional per-note field; a piano-roll duplicate must carry all of them (#4800, #4813). */
const makeExpressiveNote = (id: string, pitch: number, startBeat: number, duration: number): Note => ({
    ...makeNote(id, pitch, startBeat, duration),
    probability: 73,
    pressure: 31,
    slide: 42,
    pitchBend: -2048,
    pitchBendRangeSemitones: 12,
    channel: 3,
    articulation: 'accent',
    expression: {
        pressure: [{ offsetBeats: 0.5, value: 90 }],
        slide: [{ offsetBeats: 0.5, value: 91 }],
        pitchBend: [{ offsetBeats: 0.5, value: 1024 }],
    },
});

const latest: { current: Handlers | null } = { current: null };

const Harness = ({ args }: { args: HarnessArgs }): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const handlers = usePianoRollInteractions({ ...args, canvasRef });
    useEffect(() => {
        latest.current = handlers;
    });
    return (
        <canvas
            ref={canvasRef}
            aria-label="piano-roll-test-surface"
            tabIndex={0}
            onMouseDown={handlers.handleMouseDown}
            onMouseMove={handlers.handleMouseMove}
            onMouseUp={handlers.handleMouseUp}
            onMouseLeave={handlers.handleMouseLeave}
            onPointerCancel={handlers.cancelLasso}
            onBlur={handlers.cancelLasso}
            onDoubleClick={handlers.handleDoubleClick}
            onKeyDown={handlers.handleKeyDown}
            onContextMenu={handlers.handleContextMenu}
        />
    );
};

const setSelectedNoteIds = vi.fn();
const setStepBeat = vi.fn();
const setZoom = vi.fn();
const draw = vi.fn();

const buildArgs = (overrides: Partial<HarnessArgs> = {}): HarnessArgs => ({
    scrollRef: { current: null },
    pointed: createPianoRollPointedSignal(),
    clipId: 'clip-1',
    trackId: 'track-1',
    notes: [makeNote('n1', 60, 2, 2)],
    beatWidth: BEAT_W,
    rowHeight: ROW_HEIGHT,
    gridSnap: 1,
    scaleType: 'chromatic',
    scaleRoot: 0,
    isFolded: false,
    stepInput: false,
    stepBeat: 4,
    setStepBeat,
    chordMode: false,
    chordType: 'major',
    paintMode: false,
    lassoMode: false,
    selectedNoteIds: new Set<string>(),
    setSelectedNoteIds,
    setZoom,
    draw,
    constrainToScale: false,
    notePreviewEnabled: false,
    drawPreviewRef: { current: null },
    rubberBandRef: { current: null },
    lassoPathRef: { current: null },
    dragPreviewRef: { current: null },
    ...overrides,
});

const renderRoll = (
    overrides: Partial<HarnessArgs> = {}
): { canvas: HTMLElement; args: HarnessArgs; unmount: () => void } => {
    const args = buildArgs(overrides);
    const view = render(<Harness args={args} />);
    return { canvas: screen.getByLabelText('piano-roll-test-surface'), args, unmount: view.unmount };
};

/** The edge colour of each note body the renderer strokes for the gesture as it stands, all on pitch 70. */
const strokedEdges = (args: HarnessArgs, notes: Note[]): unknown[] => {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) {
        throw new TypeError('expected the 2d canvas stub');
    }
    const edges: unknown[] = [];
    vi.spyOn(ctx, 'stroke').mockImplementation(() => {
        edges.push(ctx.strokeStyle);
    });
    drawActiveNotes({
        ctx,
        pitchToRow: new Map([[70, 0]]),
        notes,
        beatWidth: BEAT_W,
        selectedNoteIds: new Set(),
        tracks: null,
        trackId: 'track-1',
        clipId: 'clip-1',
        view: { leftPx: 0, rightPx: 1000 },
        dragPreview: args.dragPreviewRef.current,
        rowHeight: ROW_HEIGHT,
        rowColorFor: () => '#000000',
        pointedNoteId: null,
        audibleWindow: undefined,
    });
    return edges;
};

describe('usePianoRollInteractions', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.preferencesState = { defaultVelocity: PREFERRED_DEFAULT_VELOCITY };
        mocks.addMidiNote.mockImplementation((_clipId, pitch, startBeat, duration, velocity) => ({
            id: mocks.nextId(),
            pitch,
            startBeat,
            duration,
            velocity,
        }));
        mocks.batchAddMidiNotes.mockImplementation((_clipId, list: Array<Omit<Note, 'id'> & { id?: string }>) =>
            list.map((entry) => {
                // The real admission mints an id when the caller passes none; the caller's
                // explicit `id: undefined` must not override the minted one.
                const { id: _callerId, ...fields } = entry;
                return { id: mocks.nextId(), ...fields };
            })
        );
        mocks.getNotesForClip.mockReturnValue([]);
        mocks.previewEngine?.resetGraph();
        mocks.playAuditionNote.mockReturnValue(mocks.auditionStop);
        // The store keeps the beat of the last seek and the latest-value channel
        // a later tick's beat; the split must follow the beat the gesture clock
        // stamps on the key press.
        mocks.getTransportState.mockReturnValue({ playheadPosition: 40 });
        playheadPositionRef.current = 9;
        mocks.captureGestureBeat.mockReturnValue(2.5);
        mocks.stepRecordState = { currentPitch: 62 };
        latest.current = null;
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    describe('selected frozen take callbacks', () => {
        const original = { ...makeNote('original-row', 60, 5.5, 2, 90), recordingPassIndex: 0 };
        const anotherPass = { ...makeNote('other-row', 62, 9.5, 1, 85), recordingPassIndex: 1 };
        const firstView = makeNote('view-first', 60, 2, 2, 90);
        const repeatView = makeNote('view-repeat', 60, 6, 2, 90);
        const otherView = makeNote('view-other', 62, 4, 1, 85);
        const projection = {
            notes: [firstView, repeatView, otherView],
            baseOccurrences: [],
            baseControllers: [],
            basePitchBends: [],
            frozenControllers: [],
            frozenPitchBends: [],
            baseNotes: [],
            baseOwnersByViewId: new Map(),
            ownersByViewId: new Map([
                [
                    firstView.id,
                    {
                        laneId: 'lane',
                        takeId: 'first',
                        sourceClipId: 'source',
                        sourceEntryBeat: 5,
                        row: original,
                        occurrenceIndex: 0,
                        displayedStartBeat: 2,
                        displayedDuration: 2,
                        soundingEndBeat: 16,
                        showsNoteStart: true,
                    },
                ],
                [
                    repeatView.id,
                    {
                        laneId: 'lane',
                        takeId: 'first',
                        sourceClipId: 'source',
                        sourceEntryBeat: 5,
                        row: original,
                        occurrenceIndex: 1,
                        displayedStartBeat: 6,
                        displayedDuration: 2,
                        soundingEndBeat: 16,
                        showsNoteStart: true,
                    },
                ],
                [
                    otherView.id,
                    {
                        laneId: 'lane',
                        takeId: 'second',
                        sourceClipId: 'source',
                        sourceEntryBeat: 9,
                        row: anotherPass,
                        occurrenceIndex: 1,
                        displayedStartBeat: 4,
                        displayedDuration: 1,
                        soundingEndBeat: 16,
                        showsNoteStart: true,
                    },
                ],
            ]),
            coveredWindows: [{ startBeat: 0, endBeat: 8 }],
            takeRowRoomBeats: () => Infinity,
            insertOwnerAtBeat: (beat: number) => {
                if (beat !== 4) {
                    return null;
                }
                return {
                    laneId: 'lane',
                    takeId: 'second',
                    sourceClipId: 'source',
                    sourceBeat: 9.5,
                    recordingPassIndex: 1,
                    slotPresent: true,
                };
            },
        };

        it('moves repeated views through one original row action, preserving source coordinates', () => {
            const { canvas } = renderRoll({
                notes: [firstView, repeatView],
                selectedNoteIds: new Set([firstView.id, repeatView.id]),
                takeProjections: new Map([['clip-1', projection]]),
            });
            fireEvent.mouseDown(canvas, { clientX: 100, clientY: yForPitch(60) });
            fireEvent.mouseMove(canvas, { clientX: 140, clientY: yForPitch(60) });
            fireEvent.mouseUp(canvas, { clientX: 140, clientY: yForPitch(60) });
            expect(executeAppActionBatch).toHaveBeenCalledTimes(1);
            expect(executeAppActionBatch).toHaveBeenCalledWith(
                [
                    {
                        type: 'replaceOriginalMidiTakeRow',
                        payload: expect.objectContaining({
                            takeId: 'first',
                            rowId: original.id,
                            expected: original,
                            replacement: { ...original, startBeat: 6.5 },
                        }),
                    },
                ],
                expect.objectContaining({ groupLabel: 'Move 1 note' })
            );
            expect(mocks.moveMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it('resizes and deletes the selected original instead of the base clip row', () => {
            const { canvas } = renderRoll({ notes: [firstView], takeProjections: new Map([['clip-1', projection]]) });
            fireEvent.mouseDown(canvas, { clientX: 155, clientY: yForPitch(60) });
            fireEvent.mouseMove(canvas, { clientX: 195, clientY: yForPitch(60) });
            fireEvent.mouseUp(canvas, { clientX: 195, clientY: yForPitch(60) });
            expect(executeUserAppAction).toHaveBeenCalledWith({
                type: 'replaceOriginalMidiTakeRow',
                payload: expect.objectContaining({ rowId: original.id, replacement: { ...original, duration: 3 } }),
            });
            fireEvent.doubleClick(canvas, { clientX: 100, clientY: yForPitch(60) });
            expect(executeUserAppAction).toHaveBeenLastCalledWith({
                type: 'replaceOriginalMidiTakeRow',
                payload: expect.objectContaining({ rowId: original.id, replacement: null }),
            });
            expect(mocks.resizeMidiNote).not.toHaveBeenCalled();
            expect(mocks.removeMidiNote).not.toHaveBeenCalled();
        });

        it('edges the note painted into the selected take in ink until the release', () => {
            const ink = '#f0ece7';
            const { args, canvas } = renderRoll({
                paintMode: true,
                notes: [],
                takeProjections: new Map([['clip-1', projection]]),
            });
            const painted = makeNote('view-painted', 70, 4, 1);
            const elsewhere = makeNote('view-elsewhere', 70, 1, 1);

            fireEvent.mouseDown(canvas, { clientX: 165, clientY: yForPitch(70) });
            const held = strokedEdges(args, [painted, elsewhere]);
            expect(held).toHaveLength(2);
            expect(held[0]).toBe(ink);
            expect(held[1]).not.toBe(ink);

            fireEvent.mouseUp(canvas, { clientX: 165, clientY: yForPitch(70) });
            expect(strokedEdges(args, [painted])).not.toContain(ink);
        });

        it('inserts into the selected second pass through its original source beat', () => {
            const { canvas } = renderRoll({ notes: [], takeProjections: new Map([['clip-1', projection]]) });
            fireEvent.mouseDown(canvas, { clientX: 165, clientY: yForPitch(70) });
            fireEvent.mouseUp(canvas, { clientX: 165, clientY: yForPitch(70) });
            expect(executeUserAppAction).toHaveBeenCalledWith({
                type: 'replaceOriginalMidiTakeRow',
                payload: expect.objectContaining({
                    takeId: 'second',
                    expected: null,
                    replacement: expect.objectContaining({ startBeat: 9.5, recordingPassIndex: 1, pitch: 70 }),
                }),
            });
            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });
    });

    it('moves and deletes two base-gap views once through their shared original base note', () => {
        const original = makeNote('base-original', 60, 0, 6, 80);
        const first = makeNote('base-gap-first', 60, 0, 2, 80);
        const second = makeNote('base-gap-second', 60, 4, 2, 80);
        const projection = {
            notes: [],
            baseOccurrences: [],
            baseControllers: [],
            basePitchBends: [],
            frozenControllers: [],
            frozenPitchBends: [],
            baseNotes: [first, second],
            ownersByViewId: new Map(),
            baseOwnersByViewId: new Map([
                [
                    first.id,
                    {
                        row: original,
                        displayedStartBeat: 0,
                        displayedDuration: 2,
                        soundingEndBeat: 16,
                        showsNoteStart: true,
                    },
                ],
                [
                    second.id,
                    {
                        row: original,
                        displayedStartBeat: 4,
                        displayedDuration: 2,
                        soundingEndBeat: 16,
                        showsNoteStart: true,
                    },
                ],
            ]),
            coveredWindows: [{ startBeat: 2, endBeat: 4 }],
            insertOwnerAtBeat: () => null,
            takeRowRoomBeats: () => Infinity,
        };
        const { canvas, unmount } = renderRoll({
            notes: [first, second],
            selectedNoteIds: new Set([first.id, second.id]),
            takeProjections: new Map([['clip-1', projection]]),
        });
        fireEvent.mouseDown(canvas, { clientX: 20, clientY: yForPitch(60) });
        fireEvent.mouseMove(canvas, { clientX: 60, clientY: yForPitch(60) });
        fireEvent.mouseUp(canvas, { clientX: 60, clientY: yForPitch(60) });
        expect(mocks.moveMidiNote).toHaveBeenCalledTimes(1);
        expect(mocks.moveMidiNote).toHaveBeenCalledWith('clip-1', original.id, 60, 1);
        const undoMove = mocks.pushUndoEntry.mock.calls[0]?.[1] as () => void;
        undoMove();
        expect(mocks.moveMidiNote).toHaveBeenLastCalledWith('clip-1', original.id, 60, 0);
        unmount();

        mocks.removeMidiNote.mockClear();
        const deleted = renderRoll({
            notes: [first, second],
            selectedNoteIds: new Set([first.id, second.id]),
            takeProjections: new Map([['clip-1', projection]]),
        });
        fireEvent.keyDown(deleted.canvas, { key: 'Delete' });
        expect(mocks.removeMidiNote).toHaveBeenCalledTimes(1);
        expect(mocks.removeMidiNote).toHaveBeenCalledWith('clip-1', original.id);
    });

    // Issue #2299. The canvas covers the viewport, not the arrangement: it is
    // pinned at the right edge of the pitch rail, so `clientX - rect.left` is
    // a position inside the visible slice and says nothing about which beat
    // was clicked. Every pointer conversion has to add the container's
    // `scrollLeft`, and a beat that cannot be hit is as unreachable as one
    // that was never laid out — the extent fix is only half the repair
    // without this half.
    describe('pointer coordinates under a scrolled viewport', () => {
        /** Places the canvas where the sticky element actually sits on screen. */
        const pinCanvasToContentEdge = (canvas: HTMLElement): void => {
            canvas.getBoundingClientRect = (): DOMRect =>
                ({ left: PITCH_RAIL_W, top: 0, right: PITCH_RAIL_W + 1200, bottom: 982 }) as DOMRect;
        };

        const scrolledViewport = (scrollLeft: number): { current: HTMLElement } => {
            const element = document.createElement('div');
            Object.defineProperty(element, 'scrollLeft', { value: scrollLeft, configurable: true });
            return { current: element };
        };

        it.each([8, 32])('hits the painted pitch row at height %i', (rowHeight) => {
            const { canvas } = renderRoll({ rowHeight });
            pinCanvasToContentEdge(canvas);
            fireEvent.mouseDown(canvas, {
                clientX: PITCH_RAIL_W + 100,
                clientY: RULER + 67 * rowHeight + rowHeight / 2,
            });
            expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set(['n1']));
        });

        it('hits a note hundreds of beats in, scrolled into view at 400% zoom', () => {
            // 400% zoom → beatWidth 160. The note spans content x 40000–40320;
            // scrolled to 39500 it is painted 500–820px into the viewport.
            const farNote = makeNote('far', 60, 250, 2);
            const { canvas } = renderRoll({
                notes: [farNote],
                beatWidth: 160,
                scrollRef: scrolledViewport(39_500),
            });
            pinCanvasToContentEdge(canvas);

            fireEvent.mouseDown(canvas, { clientX: PITCH_RAIL_W + 560, clientY: yForPitch(60) });

            expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set(['far']));
        });

        it('hits a note on a second opened clip past the primary clip extent', () => {
            const openedNote = makeNote('opened', 62, 250, 2);
            const { canvas } = renderRoll({
                notes: [],
                openedClipNotes: { 'clip-2': [openedNote] },
                beatWidth: 160,
                scrollRef: scrolledViewport(39_500),
            });
            pinCanvasToContentEdge(canvas);

            fireEvent.mouseDown(canvas, { clientX: PITCH_RAIL_W + 560, clientY: yForPitch(62) });

            expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set(['opened']));
        });

        it('stamps at the scrolled beat, not the beat under the same pixel at scroll 0', () => {
            const { canvas } = renderRoll({ notes: [], scrollRef: scrolledViewport(400) });
            pinCanvasToContentEdge(canvas);

            // beatWidth 40, scrollLeft 400 → 10 beats scrolled past; 80px into
            // the viewport is 2 more beats.
            fireEvent.mouseDown(canvas, { clientX: PITCH_RAIL_W + 80, clientY: yForPitch(70) });
            fireEvent.mouseUp(canvas, { clientX: PITCH_RAIL_W + 80, clientY: yForPitch(70) });

            expect(mocks.addMidiNote).toHaveBeenCalledWith('clip-1', 70, 12, 1, PREFERRED_DEFAULT_VELOCITY);
        });

        it('reports the scrolled beat to the context menu', () => {
            const { canvas } = renderRoll({ scrollRef: scrolledViewport(400) });
            pinCanvasToContentEdge(canvas);

            fireEvent.contextMenu(canvas, { clientX: PITCH_RAIL_W + 80, clientY: yForPitch(70) });

            expect(latest.current?.ctxMenu?.beat).toBe(12);
        });
    });

    describe('note stamping and selection', () => {
        it('stamps a note at the clicked grid cell on click without drag', () => {
            const { canvas } = renderRoll();

            // Empty cell: pitch 70, x = 45px → beat snaps to 1
            fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70) });
            fireEvent.mouseUp(canvas, { clientX: 45, clientY: yForPitch(70) });

            expect(mocks.addMidiNote).toHaveBeenCalledWith('clip-1', 70, 1, 1, PREFERRED_DEFAULT_VELOCITY);
            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                'Draw MIDI note',
                expect.any(Function),
                expect.any(Function)
            );
            expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set());
        });

        it.each([96, 127, 21, 0])('stamps a note at pitch %i, outside the old 24..83 range', (pitch) => {
            const { canvas } = renderRoll({ notes: [] });

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(pitch) });
            fireEvent.mouseUp(canvas, { clientX: 45, clientY: yForPitch(pitch) });

            expect(mocks.addMidiNote).toHaveBeenCalledWith('clip-1', pitch, 1, 1, PREFERRED_DEFAULT_VELOCITY);
        });

        it('stamps in the cell containing the pointer when the click lands in the right half of a cell', () => {
            const { canvas } = renderRoll({ notes: [] });

            // x = 70px is 1.75 beats: inside cell [1, 2), so the note starts at 1, not at the nearer line 2.
            fireEvent.mouseDown(canvas, { clientX: 70, clientY: yForPitch(70) });
            fireEvent.mouseUp(canvas, { clientX: 70, clientY: yForPitch(70) });

            expect(mocks.addMidiNote).toHaveBeenCalledTimes(1);
            expect(mocks.addMidiNote).toHaveBeenCalledWith('clip-1', 70, 1, 1, PREFERRED_DEFAULT_VELOCITY);
        });

        it('floors to the cell of a fine grid and keeps a pointer exactly on a grid line in that cell', () => {
            const fine = renderRoll({ notes: [], gridSnap: 0.25 });
            // 0.9 beats is inside [0.75, 1.0); 1.2 beats is inside [1.0, 1.25).
            fireEvent.mouseDown(fine.canvas, { clientX: 36, clientY: yForPitch(70) });
            fireEvent.mouseUp(fine.canvas, { clientX: 36, clientY: yForPitch(70) });
            fireEvent.mouseDown(fine.canvas, { clientX: 48, clientY: yForPitch(72) });
            fireEvent.mouseUp(fine.canvas, { clientX: 48, clientY: yForPitch(72) });
            fine.unmount();

            // 0.3 / 0.1 is 2.9999999999999996 in floating point; the pointer sits on the line at beat 0.3.
            const boundary = renderRoll({ notes: [], gridSnap: 0.1, beatWidth: 100 });
            fireEvent.mouseDown(boundary.canvas, { clientX: 30, clientY: yForPitch(74) });
            fireEvent.mouseUp(boundary.canvas, { clientX: 30, clientY: yForPitch(74) });

            const starts = mocks.addMidiNote.mock.calls.map((call) => [call[1], call[2]]);
            expect(starts[0]).toEqual([70, 0.75]);
            expect(starts[1]).toEqual([72, 1]);
            expect(starts[2]?.[0]).toBe(74);
            expect(starts[2]?.[1]).toBeCloseTo(0.3, 9);
        });

        it('stamps at the unsnapped pointer beat when the grid is off', () => {
            const { canvas } = renderRoll({ notes: [], gridSnap: 0 });

            fireEvent.mouseDown(canvas, { clientX: 70, clientY: yForPitch(70) });
            fireEvent.mouseUp(canvas, { clientX: 70, clientY: yForPitch(70) });

            expect(mocks.addMidiNote.mock.calls[0]?.[2]).toBe(1.75);
        });

        it('a second click at the same point hits the stamped note instead of stacking a duplicate', () => {
            const args = buildArgs({ notes: [] });
            const view = render(<Harness args={args} />);
            const canvas = screen.getByLabelText('piano-roll-test-surface');

            fireEvent.mouseDown(canvas, { clientX: 70, clientY: yForPitch(70) });
            fireEvent.mouseUp(canvas, { clientX: 70, clientY: yForPitch(70) });
            const stamped = mocks.addMidiNote.mock.results[0]?.value;
            expect(mocks.addMidiNote).toHaveBeenCalledTimes(1);

            // The store now holds the note; the hook sees it through `notes`.
            view.rerender(<Harness args={{ ...args, notes: [stamped] }} />);
            fireEvent.mouseDown(canvas, { clientX: 70, clientY: yForPitch(70) });
            fireEvent.mouseUp(canvas, { clientX: 70, clientY: yForPitch(70) });

            expect(mocks.addMidiNote).toHaveBeenCalledTimes(1);
            expect(setSelectedNoteIds).toHaveBeenLastCalledWith(new Set([stamped.id]));
        });

        it('undo of a stamped note removes exactly the created note', () => {
            const { canvas } = renderRoll();
            fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70) });
            fireEvent.mouseUp(canvas, { clientX: 45, clientY: yForPitch(70) });
            const createdId = mocks.addMidiNote.mock.results[0]?.value.id;

            const undoFn = mocks.pushUndoEntry.mock.calls[0]?.[1];
            undoFn();

            expect(mocks.removeMidiNote).toHaveBeenCalledWith('clip-1', createdId);
        });

        it('ignores mouse-down inside the beat ruler strip', () => {
            const { canvas } = renderRoll();

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: 10 });
            fireEvent.mouseUp(canvas, { clientX: 45, clientY: 10 });

            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(setSelectedNoteIds).not.toHaveBeenCalled();
        });

        it('treats the ruler as covering the rows scrolled under it', () => {
            const viewport = document.createElement('div');
            Object.defineProperty(viewport, 'scrollTop', { value: 640, configurable: true });
            const { canvas } = renderRoll({
                scrollRef: { current: viewport },
                notes: [makeNote('hidden', 88, 0, 4)],
            });

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: 640 + 10 });
            fireEvent.mouseUp(canvas, { clientX: 45, clientY: 640 + 10 });
            fireEvent.doubleClick(canvas, { clientX: 45, clientY: 640 + 10 });

            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.removeMidiNote).not.toHaveBeenCalled();
            expect(setSelectedNoteIds).not.toHaveBeenCalled();
        });

        it('neither points at nor auditions a note hovered under the scrolled ruler', () => {
            vi.useFakeTimers();
            const viewport = document.createElement('div');
            Object.defineProperty(viewport, 'scrollTop', { value: 640, configurable: true });
            const pointed = createPianoRollPointedSignal();
            const { canvas } = renderRoll({
                scrollRef: { current: viewport },
                notes: [makeNote('hidden', 88, 0, 4)],
                notePreviewEnabled: true,
                pointed,
            });

            fireEvent.mouseMove(canvas, { clientX: 45, clientY: 640 + 10 });
            vi.advanceTimersByTime(1000);

            expect(pointed.get()).toBeNull();
            expect(mocks.playAuditionNote).not.toHaveBeenCalled();
        });

        it('reports the pointed row and note, and nothing over the ruler or outside the roll', () => {
            const pointed = createPianoRollPointedSignal();
            const { canvas } = renderRoll({ pointed });

            fireEvent.mouseMove(canvas, { clientX: 100, clientY: yForPitch(60) });
            expect(pointed.get()).toEqual({ pitch: 60, noteId: 'n1' });

            fireEvent.mouseMove(canvas, { clientX: 300, clientY: yForPitch(64) });
            expect(pointed.get()).toEqual({ pitch: 64, noteId: null });

            fireEvent.mouseMove(canvas, { clientX: 100, clientY: 10 });
            expect(pointed.get()).toBeNull();

            fireEvent.mouseMove(canvas, { clientX: 100, clientY: yForPitch(60) });
            fireEvent.mouseLeave(canvas);
            expect(pointed.get()).toBeNull();
        });

        it('selects the note under the cursor on body mouse-down and auditions it', () => {
            const { canvas } = renderRoll();

            // n1 body: beats 2–4 at pitch 60 → x 88–152
            fireEvent.mouseDown(canvas, { clientX: 100, clientY: yForPitch(60) });

            expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set(['n1']));
            expect(mocks.playAuditionNote).toHaveBeenCalledWith('track-1', 60, 100);
        });

        it('shift-click toggles note membership in the selection', () => {
            const { canvas } = renderRoll({ selectedNoteIds: new Set(['n1']) });

            fireEvent.mouseDown(canvas, { clientX: 100, clientY: yForPitch(60), shiftKey: true });

            const updater = setSelectedNoteIds.mock.calls[0]?.[0];
            expect(typeof updater).toBe('function');
            expect(updater(new Set(['n1']))).toEqual(new Set());
            expect(updater(new Set())).toEqual(new Set(['n1']));
        });

        it('stops the audition when the mouse is released', () => {
            const { canvas } = renderRoll();

            fireEvent.mouseDown(canvas, { clientX: 100, clientY: yForPitch(60) });
            expect(mocks.auditionStop).not.toHaveBeenCalled();

            fireEvent.mouseUp(canvas, { clientX: 100, clientY: yForPitch(60) });
            expect(mocks.auditionStop).toHaveBeenCalledTimes(1);
        });
    });

    describe('rubber-band selection', () => {
        it('selects notes across opened clips instead of stamping a chord when dragged from empty space', () => {
            mocks.stampChord.mockReturnValue([]);
            const { canvas } = renderRoll({
                chordMode: true,
                openedClipNotes: { 'clip-2': [makeNote('n2', 62, 1, 1)] },
            });

            fireEvent.mouseDown(canvas, { clientX: 10, clientY: yForPitch(70) });
            expect(mocks.stampChord).not.toHaveBeenCalled();
            fireEvent.mouseMove(canvas, { clientX: 200, clientY: yForPitch(58) });
            fireEvent.mouseUp(canvas, { clientX: 200, clientY: yForPitch(58) });

            expect(setSelectedNoteIds).toHaveBeenLastCalledWith(new Set(['n1', 'n2']));
            expect(mocks.stampChord).not.toHaveBeenCalled();
            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it('does not stamp a pending chord when the pointer leaves', () => {
            const { canvas } = renderRoll({ chordMode: true });

            fireEvent.mouseDown(canvas, { clientX: 10, clientY: yForPitch(70) });
            fireEvent.mouseLeave(canvas, { clientX: 10, clientY: yForPitch(70) });
            fireEvent.mouseUp(canvas, { clientX: 10, clientY: yForPitch(70) });

            expect(mocks.stampChord).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it('does not stamp into a clip that loses focus while the chord is pending', () => {
            const args = buildArgs({ chordMode: true, focusedClipId: 'clip-2', openedClipNotes: { 'clip-2': [] } });
            const view = render(<Harness args={args} />);
            const canvas = screen.getByLabelText('piano-roll-test-surface');

            fireEvent.mouseDown(canvas, { clientX: 10, clientY: yForPitch(70) });
            view.rerender(<Harness args={{ ...args, focusedClipId: 'clip-1' }} />);
            fireEvent.mouseUp(canvas, { clientX: 10, clientY: yForPitch(70) });

            expect(mocks.stampChord).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it('keeps chord-mode Alt empty clicks select-only and Shift drags additive', () => {
            const { canvas } = renderRoll({ chordMode: true });
            fireEvent.mouseDown(canvas, { clientX: 10, clientY: yForPitch(70), altKey: true });
            fireEvent.mouseUp(canvas, { clientX: 10, clientY: yForPitch(70), altKey: true });
            expect(mocks.stampChord).not.toHaveBeenCalled();

            fireEvent.mouseDown(canvas, { clientX: 10, clientY: yForPitch(70), shiftKey: true });
            fireEvent.mouseMove(canvas, { clientX: 200, clientY: yForPitch(58), shiftKey: true });
            fireEvent.mouseUp(canvas, { clientX: 200, clientY: yForPitch(58), shiftKey: true });
            const updater = setSelectedNoteIds.mock.lastCall?.[0];
            expect(updater(new Set(['other']))).toEqual(new Set(['other', 'n1']));
            expect(mocks.stampChord).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it('selects intersecting notes on a meaningful drag and never stamps', () => {
            const { canvas } = renderRoll();

            fireEvent.mouseDown(canvas, { clientX: 60, clientY: yForPitch(70) });
            fireEvent.mouseMove(canvas, { clientX: 200, clientY: yForPitch(58) });
            fireEvent.mouseUp(canvas, { clientX: 200, clientY: yForPitch(58) });

            expect(setSelectedNoteIds).toHaveBeenLastCalledWith(new Set(['n1']));
            expect(mocks.addMidiNote).not.toHaveBeenCalled();
        });

        it('merges into the previous selection when shift is held on release', () => {
            const { canvas } = renderRoll();

            fireEvent.mouseDown(canvas, { clientX: 60, clientY: yForPitch(70) });
            fireEvent.mouseMove(canvas, { clientX: 200, clientY: yForPitch(58) });
            fireEvent.mouseUp(canvas, { clientX: 200, clientY: yForPitch(58), shiftKey: true });

            const updater = setSelectedNoteIds.mock.lastCall?.[0];
            expect(typeof updater).toBe('function');
            expect(updater(new Set(['other']))).toEqual(new Set(['other', 'n1']));
        });

        it('alt-drag in empty space is select-only: no stamp on a still click', () => {
            const { canvas } = renderRoll();

            fireEvent.mouseDown(canvas, { clientX: 300, clientY: yForPitch(70), altKey: true });
            fireEvent.mouseUp(canvas, { clientX: 300, clientY: yForPitch(70) });

            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            // Selection cleared both on mouse-down (non-shift alt) and on release
            expect(setSelectedNoteIds).toHaveBeenLastCalledWith(new Set());
        });

        it('also picks up notes from other opened clips', () => {
            const { canvas } = renderRoll({
                openedClipNotes: { 'clip-2': [makeNote('n2', 62, 1, 1)] },
            });

            fireEvent.mouseDown(canvas, { clientX: 10, clientY: yForPitch(70) });
            fireEvent.mouseMove(canvas, { clientX: 200, clientY: yForPitch(58) });
            fireEvent.mouseUp(canvas, { clientX: 200, clientY: yForPitch(58) });

            expect(setSelectedNoteIds).toHaveBeenLastCalledWith(new Set(['n1', 'n2']));
        });
    });

    describe('move, duplicate, and resize drags', () => {
        it('moving a note commits the new position and pushes an undo entry', () => {
            const { args, canvas } = renderRoll();

            fireEvent.mouseDown(canvas, { clientX: 100, clientY: yForPitch(60) });
            fireEvent.mouseMove(canvas, { clientX: 140, clientY: yForPitch(60) });

            expect(args.dragPreviewRef.current).toEqual({
                noteIds: new Set(['n1']),
                beatDelta: 1,
                pitchDelta: 0,
                isDuplicate: false,
            });
            expect(draw).toHaveBeenCalled();

            fireEvent.mouseUp(canvas, { clientX: 140, clientY: yForPitch(60) });

            expect(mocks.moveMidiNote).toHaveBeenCalledWith('clip-1', 'n1', 60, 3);
            expect(mocks.pushUndoEntry).toHaveBeenCalledWith('Move 1 note', expect.any(Function), expect.any(Function));
            expect(args.dragPreviewRef.current).toBeNull();
        });

        it('dragging one row up transposes the note a semitone', () => {
            const { canvas } = renderRoll();

            fireEvent.mouseDown(canvas, { clientX: 100, clientY: yForPitch(60) });
            fireEvent.mouseMove(canvas, { clientX: 100, clientY: yForPitch(60) - ROW });
            fireEvent.mouseUp(canvas, { clientX: 100, clientY: yForPitch(60) - ROW });

            expect(mocks.moveMidiNote).toHaveBeenCalledWith('clip-1', 'n1', 61, 2);
        });

        it('stops a note dragged into the scrolled ruler at the first shown row, and points there', () => {
            const viewport = document.createElement('div');
            // Row 18 (pitch 109) starts 2px above the ruler's lower edge.
            Object.defineProperty(viewport, 'scrollTop', { value: 290, configurable: true });
            const pointed = createPianoRollPointedSignal();
            const { args, canvas } = renderRoll({
                scrollRef: { current: viewport },
                notes: [makeNote('n1', 105, 2, 2)],
                pointed,
            });

            fireEvent.mouseDown(canvas, { clientX: 100, clientY: yForPitch(105) + 4 });
            fireEvent.mouseMove(canvas, { clientX: 100, clientY: 295 });

            expect(args.dragPreviewRef.current?.pitchDelta).toBe(4);
            expect(pointed.get()).toEqual({ pitch: 109, noteId: 'n1' });
        });

        it.each([
            [
                'released on the ruler',
                (canvas: HTMLElement) => fireEvent.mouseUp(canvas, { clientX: 45, clientY: 270 }),
            ],
            ['left', (canvas: HTMLElement) => fireEvent.mouseLeave(canvas, { clientX: 45, clientY: 270 })],
        ])('adds no note when a press just under the ruler is dragged up and %s', (_end, release) => {
            const viewport = document.createElement('div');
            Object.defineProperty(viewport, 'scrollTop', { value: 300, configurable: true });
            const { args, canvas } = renderRoll({ scrollRef: { current: viewport } });

            // 1px under the ruler, so the box stopped there stays the size of a click.
            fireEvent.mouseDown(canvas, { clientX: 45, clientY: 319 });
            fireEvent.mouseMove(canvas, { clientX: 45, clientY: 270 });
            const boxHeight = args.rubberBandRef.current?.h;
            release(canvas);

            expect(boxHeight).toBe(1);
            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it('adds no note when the pointer comes back to the press after a drag under the ruler', () => {
            const viewport = document.createElement('div');
            Object.defineProperty(viewport, 'scrollTop', { value: 300, configurable: true });
            const { canvas } = renderRoll({ scrollRef: { current: viewport } });

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: 319 });
            fireEvent.mouseMove(canvas, { clientX: 45, clientY: 270 });
            fireEvent.mouseUp(canvas, { clientX: 45, clientY: 319 });

            expect(mocks.addMidiNote).not.toHaveBeenCalled();
        });

        it('adds no note when the release is far from the press with no move between', () => {
            const viewport = document.createElement('div');
            Object.defineProperty(viewport, 'scrollTop', { value: 300, configurable: true });
            const { canvas } = renderRoll({ scrollRef: { current: viewport } });

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: 319 });
            fireEvent.mouseUp(canvas, { clientX: 45, clientY: 270 });

            expect(mocks.addMidiNote).not.toHaveBeenCalled();
        });

        it('still adds a note for a still click just under the ruler', () => {
            const viewport = document.createElement('div');
            Object.defineProperty(viewport, 'scrollTop', { value: 300, configurable: true });
            const { canvas } = renderRoll({ scrollRef: { current: viewport } });

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: 319 });
            fireEvent.mouseUp(canvas, { clientX: 45, clientY: 319 });

            expect(mocks.addMidiNote).toHaveBeenCalledTimes(1);
        });

        it.each([
            { stamps: 'a note', chordMode: false, stamp: mocks.addMidiNote },
            { stamps: 'a chord', chordMode: true, stamp: mocks.stampChord },
        ])('adds $stamps when the pointer goes away and comes back far from the ruler', ({ chordMode, stamp }) => {
            mocks.stampChord.mockReturnValue([{ id: 'ch1' }]);
            const { canvas } = renderRoll({ chordMode, notes: [] });

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70) });
            fireEvent.mouseMove(canvas, { clientX: 55, clientY: yForPitch(70) });
            fireEvent.mouseMove(canvas, { clientX: 45, clientY: yForPitch(70) });
            fireEvent.mouseUp(canvas, { clientX: 45, clientY: yForPitch(70) });

            expect(stamp).toHaveBeenCalledTimes(1);
        });

        it('adds a note when the roll scrolls under a press held still', () => {
            const viewport = document.createElement('div');
            let scrollTop = 0;
            Object.defineProperty(viewport, 'scrollTop', { get: () => scrollTop, configurable: true });
            const { canvas } = renderRoll({ scrollRef: { current: viewport }, notes: [] });

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70) });
            // Scrolled 100px: the canvas moves up, so the resting pointer is that much further down it.
            scrollTop = 100;
            vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -100, 800, 4000));
            fireEvent.mouseUp(canvas, { clientX: 45, clientY: yForPitch(70) });

            expect(mocks.addMidiNote).toHaveBeenCalledWith('clip-1', 70, 1, 1, PREFERRED_DEFAULT_VELOCITY);
        });

        it('leaves out a hidden note that a lasso stopped at the ruler only touches', () => {
            const viewport = document.createElement('div');
            // Row 20 (pitch 107) starts exactly at the ruler's lower edge.
            Object.defineProperty(viewport, 'scrollTop', { value: 320, configurable: true });
            const { canvas } = renderRoll({
                scrollRef: { current: viewport },
                lassoMode: true,
                notes: [makeNote('shown', 107, 1, 1), makeNote('hidden', 108, 1, 1)],
            });

            fireEvent.mouseDown(canvas, { clientX: 200, clientY: yForPitch(105) });
            fireEvent.mouseMove(canvas, { clientX: 10, clientY: yForPitch(105) });
            fireEvent.mouseMove(canvas, { clientX: 10, clientY: 200 });
            fireEvent.mouseMove(canvas, { clientX: 200, clientY: 200 });
            fireEvent.mouseUp(canvas, { clientX: 200, clientY: 200 });

            expect(setSelectedNoteIds).toHaveBeenLastCalledWith(new Set(['shown']));
        });

        it('keeps the pitch of a note grabbed by its bottom edge under the ruler and moved sideways', () => {
            const viewport = document.createElement('div');
            // Row 18 (pitch 109) ends on the ruler's lower edge, its last pixel still in reach.
            Object.defineProperty(viewport, 'scrollTop', { value: 304, configurable: true });
            const { args, canvas } = renderRoll({
                scrollRef: { current: viewport },
                notes: [makeNote('n1', 109, 2, 2)],
            });

            fireEvent.mouseDown(canvas, { clientX: 100, clientY: 322 });
            fireEvent.mouseMove(canvas, { clientX: 140, clientY: 322 });

            expect(args.dragPreviewRef.current).toEqual({
                noteIds: new Set(['n1']),
                beatDelta: 1,
                pitchDelta: 0,
                isDuplicate: false,
            });
        });

        it('stops a selection box dragged into the scrolled ruler at the first shown row', () => {
            const viewport = document.createElement('div');
            Object.defineProperty(viewport, 'scrollTop', { value: 300, configurable: true });
            const { args, canvas } = renderRoll({
                scrollRef: { current: viewport },
                notes: [makeNote('shown', 109, 1, 1), makeNote('hidden', 110, 1, 1)],
            });

            fireEvent.mouseDown(canvas, { clientX: 200, clientY: yForPitch(105) });
            fireEvent.mouseMove(canvas, { clientX: 10, clientY: 200 });
            const boxTop = args.rubberBandRef.current?.y;
            fireEvent.mouseUp(canvas, { clientX: 10, clientY: 200 });

            expect(boxTop).toBe(300);
            expect(setSelectedNoteIds).toHaveBeenLastCalledWith(new Set(['shown']));
        });

        it('alt-drag duplicates: original stays, copy lands at the offset position', () => {
            const original = makeExpressiveNote('n1', 60, 2, 2);
            const { canvas } = renderRoll({ notes: [original] });

            fireEvent.mouseDown(canvas, { clientX: 100, clientY: yForPitch(60), altKey: true });
            fireEvent.mouseMove(canvas, { clientX: 140, clientY: yForPitch(60), altKey: true });
            fireEvent.mouseUp(canvas, { clientX: 140, clientY: yForPitch(60), altKey: true });

            expect(mocks.moveMidiNote).not.toHaveBeenCalled();
            expect(mocks.batchAddMidiNotes).toHaveBeenCalledWith('clip-1', [
                { ...original, id: undefined, startBeat: 3 },
            ]);
            const copyId = mocks.batchAddMidiNotes.mock.results[0]?.value[0].id;
            expect(setSelectedNoteIds).toHaveBeenLastCalledWith(new Set([copyId]));
            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                'Duplicate 1 note',
                expect.any(Function),
                expect.any(Function)
            );
            const undo = mocks.pushUndoEntry.mock.calls[0]?.[1] as () => void;
            undo();
            expect(mocks.removeNotesByIds).toHaveBeenCalledWith('clip-1', [copyId]);
        });

        it('right-edge drag resizes duration and commits via resizeMidiNote', () => {
            mocks.getNotesForClip
                .mockReturnValueOnce([makeNote('n1', 60, 2, 2)])
                .mockReturnValueOnce([makeNote('n1', 60, 2, 3)]);
            const { args, canvas } = renderRoll();

            fireEvent.mouseDown(canvas, { clientX: 155, clientY: yForPitch(60) });
            fireEvent.mouseMove(canvas, { clientX: 195, clientY: yForPitch(60) });

            expect(args.dragPreviewRef.current?.durationOverride?.get('n1')).toBe(3);

            fireEvent.mouseUp(canvas, { clientX: 195, clientY: yForPitch(60) });

            expect(mocks.resizeMidiNote).toHaveBeenCalledWith('clip-1', 'n1', undefined, 3);
            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                'Resize MIDI note',
                expect.any(Function),
                expect.any(Function)
            );
        });

        it('undoing a resize restores the whole prior note, recorded expression included', () => {
            const before = {
                ...makeNote('n1', 60, 2, 2),
                expression: { pressure: [{ offsetBeats: 1.5, value: 90 }] },
            };
            const after = { ...before, duration: 1, expression: undefined };
            mocks.getNotesForClip.mockReturnValueOnce([before]).mockReturnValueOnce([after]);
            const { canvas } = renderRoll();

            fireEvent.mouseDown(canvas, { clientX: 155, clientY: yForPitch(60) });
            fireEvent.mouseMove(canvas, { clientX: 115, clientY: yForPitch(60) });
            fireEvent.mouseUp(canvas, { clientX: 115, clientY: yForPitch(60) });

            const undo = mocks.pushUndoEntry.mock.calls[0]?.[1] as () => void;
            undo();
            expect(mocks.replaceMidiNotesIfUnchanged).toHaveBeenLastCalledWith('clip-1', [
                { expected: after, replacement: before },
            ]);
            const redo = mocks.pushUndoEntry.mock.calls[0]?.[2] as () => void;
            redo();
            expect(mocks.replaceMidiNotesIfUnchanged).toHaveBeenLastCalledWith('clip-1', [
                { expected: before, replacement: after },
            ]);
        });

        it('left-edge drag moves the start and preserves the end beat', () => {
            mocks.getNotesForClip
                .mockReturnValueOnce([makeNote('n1', 60, 2, 2)])
                .mockReturnValueOnce([makeNote('n1', 60, 1, 3)]);
            const { canvas } = renderRoll();

            fireEvent.mouseDown(canvas, { clientX: 82, clientY: yForPitch(60) });
            fireEvent.mouseMove(canvas, { clientX: 42, clientY: yForPitch(60) });
            fireEvent.mouseUp(canvas, { clientX: 42, clientY: yForPitch(60) });

            // start 2 → 1, duration 2 → 3 (end beat 4 unchanged)
            expect(mocks.resizeMidiNote).toHaveBeenCalledWith('clip-1', 'n1', 1, 3);
            const before = makeNote('n1', 60, 2, 2);
            const after = makeNote('n1', 60, 1, 3);
            const undo = mocks.pushUndoEntry.mock.calls[0]?.[1] as () => void;
            const redo = mocks.pushUndoEntry.mock.calls[0]?.[2] as () => void;
            undo();
            expect(mocks.replaceMidiNotesIfUnchanged).toHaveBeenLastCalledWith('clip-1', [
                { expected: after, replacement: before },
            ]);
            redo();
            expect(mocks.replaceMidiNotesIfUnchanged).toHaveBeenLastCalledWith('clip-1', [
                { expected: before, replacement: after },
            ]);
        });

        it('a drag that returns to the origin commits nothing', () => {
            const { canvas } = renderRoll();

            fireEvent.mouseDown(canvas, { clientX: 100, clientY: yForPitch(60) });
            fireEvent.mouseMove(canvas, { clientX: 140, clientY: yForPitch(60) });
            fireEvent.mouseMove(canvas, { clientX: 100, clientY: yForPitch(60) });
            fireEvent.mouseUp(canvas, { clientX: 100, clientY: yForPitch(60) });

            expect(mocks.moveMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });
    });

    describe('paint, chord, lasso, and step-input modes', () => {
        it('paint mode adds a note per crossed grid cell during the drag', () => {
            const { canvas } = renderRoll({ paintMode: true, notes: [] });

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70) });
            expect(mocks.addMidiNote).toHaveBeenCalledWith('clip-1', 70, 1, 1, PREFERRED_DEFAULT_VELOCITY);

            fireEvent.mouseMove(canvas, { clientX: 125, clientY: yForPitch(70) });
            const paintedBeats = mocks.addMidiNote.mock.calls.map((call) => call[2]);
            expect(paintedBeats).toContain(2);
            expect(paintedBeats).toContain(3);

            fireEvent.mouseUp(canvas, { clientX: 125, clientY: yForPitch(70) });
            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                expect.stringMatching(/^Paint \d+ notes?$/),
                expect.any(Function),
                expect.any(Function)
            );
        });

        it('edges every note of a running paint gesture in ink, and none after the release', () => {
            const ink = '#f0ece7';
            const { args, canvas } = renderRoll({ paintMode: true, notes: [] });
            const painted = (): Note[] => mocks.addMidiNote.mock.results.map((result) => result.value);

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70) });
            expect(strokedEdges(args, painted())).toEqual([ink]);

            fireEvent.mouseMove(canvas, { clientX: 125, clientY: yForPitch(70) });
            const running = strokedEdges(args, painted());
            expect(running.length).toBeGreaterThan(1);
            expect(running).toEqual(painted().map(() => ink));

            fireEvent.mouseUp(canvas, { clientX: 125, clientY: yForPitch(70) });
            expect(strokedEdges(args, painted())).toHaveLength(running.length);
            expect(strokedEdges(args, painted())).not.toContain(ink);
        });

        it('paint mode starts in the cell under the pointer, not the nearer grid line', () => {
            const { canvas } = renderRoll({ paintMode: true, notes: [] });

            fireEvent.mouseDown(canvas, { clientX: 70, clientY: yForPitch(70) });
            expect(mocks.addMidiNote).toHaveBeenCalledWith('clip-1', 70, 1, 1, PREFERRED_DEFAULT_VELOCITY);

            // 3.75 beats is inside cell [3, 4): the brush stops at 3, not 4.
            fireEvent.mouseMove(canvas, { clientX: 150, clientY: yForPitch(70) });
            // The mocked store does not feed notes back, so the start cell may repeat; the set is what matters.
            expect(new Set(mocks.addMidiNote.mock.calls.map((call) => call[2]))).toEqual(new Set([1, 2, 3]));
        });

        it('chord mode stamps in the cell under the pointer', () => {
            mocks.stampChord.mockReturnValue([{ id: 'ch1' }]);
            const { canvas } = renderRoll({ chordMode: true, chordType: 'min7', notes: [] });

            fireEvent.mouseDown(canvas, { clientX: 70, clientY: yForPitch(70) });
            expect(mocks.stampChord).not.toHaveBeenCalled();
            fireEvent.mouseUp(canvas, { clientX: 70, clientY: yForPitch(70) });

            expect(mocks.stampChord).toHaveBeenCalledWith('clip-1', 70, 1, 1, PREFERRED_DEFAULT_VELOCITY, 'min7');
        });

        it('chord mode stamps a chord and selects the created notes', () => {
            mocks.stampChord.mockReturnValue([{ id: 'ch1' }, { id: 'ch2' }, { id: 'ch3' }]);
            const { canvas } = renderRoll({ chordMode: true, chordType: 'min7' });

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70) });
            expect(mocks.stampChord).not.toHaveBeenCalled();
            fireEvent.mouseUp(canvas, { clientX: 45, clientY: yForPitch(70) });

            expect(mocks.stampChord).toHaveBeenCalledWith('clip-1', 70, 1, 1, PREFERRED_DEFAULT_VELOCITY, 'min7');
            expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set(['ch1', 'ch2', 'ch3']));
            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                'Stamp min7 chord',
                expect.any(Function),
                expect.any(Function)
            );
        });

        it('step-input click adds a note at the step cursor and advances it', () => {
            const { canvas } = renderRoll({ stepInput: true, stepBeat: 4 });

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70) });

            expect(mocks.addMidiNote).toHaveBeenCalledWith('clip-1', 70, 4, 1, PREFERRED_DEFAULT_VELOCITY);
            const advance = setStepBeat.mock.calls[0]?.[0];
            expect(advance(4)).toBe(5);
        });

        it('selects the lassoed primary and opened notes by corner or vertex on release', () => {
            const { canvas, args } = renderRoll({
                lassoMode: true,
                notes: [makeNote('primary', 60, 2, 2), makeNote('crossing', 60, 1, 8)],
                openedClipNotes: {
                    'clip-2': [makeNote('opened', 59, 1, 8), makeNote('outside', 59, 6, 1)],
                },
            });

            const above = yForPitch(61);
            const below = yForPitch(59);
            fireEvent.mouseDown(canvas, { clientX: 60, clientY: above });
            fireEvent.mouseMove(canvas, { clientX: 150, clientY: above });
            fireEvent.mouseMove(canvas, { clientX: 150, clientY: below });
            fireEvent.mouseMove(canvas, { clientX: 60, clientY: below });
            fireEvent.mouseUp(canvas, { clientX: 60, clientY: above });

            expect(setSelectedNoteIds).toHaveBeenLastCalledWith(new Set(['primary', 'opened']));
            expect(args.lassoPathRef.current).toBeNull();
            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it.each([8, 32])('preserves a held lasso when row height changes to %i', (rowHeight) => {
            const args = buildArgs({ lassoMode: true });
            const { rerender } = render(<Harness args={args} />);
            const canvas = screen.getByLabelText('piano-roll-test-surface');
            const above = yForPitch(61);
            const below = yForPitch(59);
            fireEvent.mouseDown(canvas, { clientX: 60, clientY: above });
            fireEvent.mouseMove(canvas, { clientX: 200, clientY: above });
            fireEvent.mouseMove(canvas, { clientX: 200, clientY: below });
            fireEvent.mouseMove(canvas, { clientX: 60, clientY: below });
            const original = args.lassoPathRef.current!.map((point) => ({ x: point.x, y: point.y }));
            rerender(<Harness args={{ ...args, rowHeight }} />);
            expect(args.lassoPathRef.current).toEqual(
                original.map((point) => ({ x: point.x, y: (point.y * rowHeight) / ROW_HEIGHT }))
            );
            fireEvent.mouseUp(canvas, { clientX: 60, clientY: RULER + ((above - RULER) * rowHeight) / ROW_HEIGHT });
            expect(setSelectedNoteIds).toHaveBeenLastCalledWith(new Set(['n1']));
            expect(args.lassoPathRef.current).toBeNull();
        });

        it('clears a lasso released before it has enough points to enclose an area', () => {
            const { canvas, args } = renderRoll({ lassoMode: true });
            fireEvent.mouseDown(canvas, { clientX: 60, clientY: yForPitch(61) });
            fireEvent.mouseMove(canvas, { clientX: 80, clientY: yForPitch(61) });
            expect(args.lassoPathRef.current).toHaveLength(2);

            fireEvent.mouseUp(canvas);

            expect(args.lassoPathRef.current).toBeNull();
            expect(setSelectedNoteIds).toHaveBeenLastCalledWith(new Set());
            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it.each([1, 2])('only starts the lasso on a primary press, not button %i', (button) => {
            const { canvas, args } = renderRoll({ lassoMode: true });
            const origin = { clientX: 60, clientY: yForPitch(61), button };

            fireEvent.mouseDown(canvas, origin);
            fireEvent.mouseMove(canvas, { clientX: 180, clientY: yForPitch(61) });
            fireEvent.mouseUp(canvas, origin);

            expect(args.lassoPathRef.current).toBeNull();
            expect(setSelectedNoteIds).not.toHaveBeenCalled();
            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it.each([
            [1, 4],
            [2, 2],
        ])('keeps the lasso active when button %i is pressed and released over a note', (button, mask) => {
            const { canvas, args } = renderRoll({ lassoMode: true });
            const origin = { clientX: 60, clientY: yForPitch(61) };
            fireEvent.mouseDown(canvas, { ...origin, buttons: 1 });
            fireEvent.mouseMove(canvas, { clientX: 200, clientY: yForPitch(61), buttons: 1 });
            fireEvent.mouseMove(canvas, { clientX: 200, clientY: yForPitch(59), buttons: 1 });
            fireEvent.mouseMove(canvas, { clientX: 60, clientY: yForPitch(59), buttons: 1 });
            const path = args.lassoPathRef.current;
            setSelectedNoteIds.mockClear();

            const noteBody = { clientX: 120, clientY: yForPitch(60), button };
            fireEvent.mouseDown(canvas, { ...noteBody, buttons: 1 | mask });
            fireEvent.mouseUp(canvas, { ...noteBody, buttons: 1 });

            expect(setSelectedNoteIds).not.toHaveBeenCalled();
            expect(mocks.playAuditionNote).not.toHaveBeenCalled();
            expect(args.lassoPathRef.current).toBe(path);
            fireEvent.mouseUp(canvas, origin);
            expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set(['n1']));
            expect(args.lassoPathRef.current).toBeNull();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it.each([
            ['Escape', (canvas: HTMLElement) => expect(fireEvent.keyDown(canvas, { key: 'Escape' })).toBe(false)],
            ['canvas exit', (canvas: HTMLElement) => fireEvent.mouseLeave(canvas)],
            ['pointer cancellation', (canvas: HTMLElement) => fireEvent.pointerCancel(canvas)],
            ['canvas blur', (canvas: HTMLElement) => fireEvent.blur(canvas)],
            ['window blur', () => fireEvent.blur(window)],
            [
                'context menu',
                (canvas: HTMLElement) => {
                    const clientY = yForPitch(60);
                    fireEvent.contextMenu(canvas, { clientX: 120, clientY, button: 2, buttons: 3 });
                    expect(latest.current?.ctxMenu).toEqual({ x: 120, y: clientY, beat: 3 });
                },
            ],
        ])('cancels a lasso on %s and ignores a subsequent move and release', (_eventName, cancel) => {
            const { canvas, args } = renderRoll({ lassoMode: true });
            fireEvent.mouseDown(canvas, { clientX: 60, clientY: yForPitch(61) });
            fireEvent.mouseMove(canvas, { clientX: 200, clientY: yForPitch(61) });
            fireEvent.mouseMove(canvas, { clientX: 200, clientY: yForPitch(59) });
            fireEvent.mouseMove(canvas, { clientX: 60, clientY: yForPitch(59) });
            expect(args.lassoPathRef.current).toHaveLength(4);
            setSelectedNoteIds.mockClear();

            cancel(canvas);
            fireEvent.mouseMove(canvas, { clientX: 120, clientY: yForPitch(60), buttons: 1 });
            expect(latest.current?.hoverCursor).toBe('grab');
            fireEvent.mouseUp(canvas, { clientX: 60, clientY: yForPitch(61) });

            expect(args.lassoPathRef.current).toBeNull();
            expect(setSelectedNoteIds).not.toHaveBeenCalled();
            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it('constrainToScale snaps a stamped pitch to the nearest scale degree', () => {
            const { canvas } = renderRoll({
                notes: [],
                constrainToScale: true,
                scaleType: 'major',
                scaleRoot: 0,
            });

            // Pitch 61 (C#) is not in C major → snaps down to 60 (C)
            fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(61) });
            fireEvent.mouseUp(canvas, { clientX: 45, clientY: yForPitch(61) });

            expect(mocks.addMidiNote).toHaveBeenCalledWith('clip-1', 60, 1, 1, PREFERRED_DEFAULT_VELOCITY);
        });
    });

    describe('wheel: modifier zoom cancels the browser page default', () => {
        // A cancellable native wheel event is the only way to observe the defect:
        // React registers `wheel` at its root container with `{ passive: true }`,
        // so a `preventDefault()` inside a JSX `onWheel` prop is silently inert
        // and the browser applies its own ctrl+wheel page zoom instead. jsdom
        // enforces the same passive rule, so `defaultPrevented` is a real signal.
        const dispatchWheel = (canvas: HTMLElement, init: WheelEventInit): WheelEvent => {
            const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
            act(() => {
                canvas.dispatchEvent(event);
            });
            return event;
        };

        it('cancels the page default and zooms the editor on ctrl+wheel', () => {
            const { canvas } = renderRoll();

            const event = dispatchWheel(canvas, { ctrlKey: true, deltaY: -100 });

            expect(event.defaultPrevented).toBe(true);
            const zoomUpdater = setZoom.mock.calls[0]?.[0];
            expect(zoomUpdater(1)).toBeCloseTo(1.2);
        });

        it('cancels the page default and zooms the editor on cmd+wheel', () => {
            const { canvas } = renderRoll();

            const event = dispatchWheel(canvas, { metaKey: true, deltaY: -100 });

            expect(event.defaultPrevented).toBe(true);
            const zoomUpdater = setZoom.mock.calls[0]?.[0];
            expect(zoomUpdater(1)).toBeCloseTo(1.2);
        });

        it('leaves shift+wheel and plain wheel to the native scroll container', () => {
            const { canvas } = renderRoll();

            const shiftEvent = dispatchWheel(canvas, { shiftKey: true, deltaY: 60 });
            expect(shiftEvent.defaultPrevented).toBe(false);

            const plainEvent = dispatchWheel(canvas, { deltaY: 60 });
            expect(plainEvent.defaultPrevented).toBe(false);

            expect(setZoom).not.toHaveBeenCalled();
        });
    });

    describe('wheel and hover', () => {
        it.each([1, 2].flatMap((dpr) => [4, 8, 12, 16, 24].map((width) => ({ dpr, width }))))(
            'offers a body and both edges on a $width px painted note at DPR $dpr',
            ({ width, dpr }) => {
                vi.stubGlobal('devicePixelRatio', dpr);
                const duration = (width === 4 ? 2 : width + 2) / BEAT_W;
                const { canvas } = renderRoll({ notes: [makeNote('short', 60, 2, duration)] });
                const left = 2 * BEAT_W + 1;

                fireEvent.mouseMove(canvas, { clientX: left + 0.5, clientY: yForPitch(60) });
                expect(latest.current?.hoverCursor).toBe('ew-resize');
                fireEvent.mouseMove(canvas, { clientX: left + width / 2, clientY: yForPitch(60) });
                expect(latest.current?.hoverCursor).toBe('grab');
                fireEvent.mouseMove(canvas, { clientX: left + width - 0.5, clientY: yForPitch(60) });
                expect(latest.current?.hoverCursor).toBe('ew-resize');
            }
        );

        it('drags the center of a short note as a move, with snapped beat and pitch', () => {
            const note = makeExpressiveNote('short', 60, 2, 14 / BEAT_W);
            mocks.getNotesForClip.mockReturnValue([note]);
            const { canvas } = renderRoll({ notes: [note] });

            fireEvent.mouseDown(canvas, { clientX: 87, clientY: yForPitch(60) });
            fireEvent.mouseMove(canvas, { clientX: 127, clientY: yForPitch(61) });
            fireEvent.mouseUp(canvas, { clientX: 127, clientY: yForPitch(61) });

            expect(mocks.moveMidiNote).toHaveBeenCalledWith('clip-1', 'short', 61, 3);
            expect(mocks.resizeMidiNote).not.toHaveBeenCalled();
        });

        it('extends the left edge of a below-grid note to zero without moving its end', () => {
            const note = makeNote('short', 60, 0.125, 0.0625);
            const { canvas, args } = renderRoll({ notes: [note], gridSnap: 0.25 });
            fireEvent.mouseDown(canvas, { clientX: 5.5, clientY: yForPitch(60) });
            fireEvent.mouseMove(canvas, { clientX: -4.5, clientY: yForPitch(60) });
            expect(args.dragPreviewRef.current?.beatOverride?.get('short')).toEqual({ beat: 0, duration: 0.1875 });
        });

        it.each([0.0625, 0.1].flatMap((duration) => (['left', 'right'] as const).map((edge) => ({ duration, edge }))))(
            'leaves a $duration-beat note unchanged on a sub-snap $edge drag',
            ({ duration, edge }) => {
                const note = makeNote('short', 60, 1, duration);
                const { canvas, args } = renderRoll({ notes: [note], gridSnap: 0.25 });
                const x = edge === 'left' ? 41.25 : 44.75;
                fireEvent.mouseDown(canvas, { clientX: x, clientY: yForPitch(60) });
                fireEvent.mouseMove(canvas, { clientX: x + 1, clientY: yForPitch(60) });
                const actual = {
                    left: args.dragPreviewRef.current?.beatOverride?.get('short'),
                    right: args.dragPreviewRef.current?.durationOverride?.get('short'),
                };
                const expected = { left: { beat: 1, duration }, right: duration };
                expect(actual[edge]).toEqual(expected[edge]);
                fireEvent.mouseUp(canvas, { clientX: x + 1, clientY: yForPitch(60) });
                expect(mocks.resizeMidiNote).not.toHaveBeenCalled();
                expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
            }
        );

        // Issue #2302 removed the local scrollX state this hook used to feed on
        // plain deltaX wheel — nothing read it, and it re-rendered the editor
        // every scroll frame. Plain and shift+wheel are native scrolling of the
        // surrounding container, asserted in the describe above.
        it('ctrl+wheel zooms with clamping', () => {
            const { canvas } = renderRoll();

            fireEvent.wheel(canvas, { ctrlKey: true, deltaY: -100 });
            const zoomUpdater = setZoom.mock.calls[0]?.[0];
            expect(zoomUpdater(1)).toBeCloseTo(1.2);
            expect(zoomUpdater(4)).toBe(4);
        });

        it('reports grab over a note body, ew-resize over edges, crosshair elsewhere', () => {
            const { canvas } = renderRoll();

            fireEvent.mouseMove(canvas, { clientX: 100, clientY: yForPitch(60) });
            expect(latest.current?.hoverCursor).toBe('grab');

            fireEvent.mouseMove(canvas, { clientX: 155, clientY: yForPitch(60) });
            expect(latest.current?.hoverCursor).toBe('ew-resize');

            fireEvent.mouseMove(canvas, { clientX: 300, clientY: yForPitch(60) });
            expect(latest.current?.hoverCursor).toBe('crosshair');
        });

        it('hover preview auditions the note after the 200ms debounce and auto-stops', () => {
            vi.useFakeTimers();
            const { canvas } = renderRoll({ notePreviewEnabled: true });

            fireEvent.mouseMove(canvas, { clientX: 100, clientY: yForPitch(60) });
            expect(mocks.playAuditionNote).not.toHaveBeenCalled();

            act(() => {
                vi.advanceTimersByTime(200);
            });
            const group = mocks.playAuditionNote.mock.calls[0]?.[3];
            expect(group?.isCurrent()).toBe(true);
            expect(mocks.playAuditionNote).toHaveBeenCalledWith('track-1', 60, 100, group);

            act(() => {
                vi.advanceTimersByTime(500);
            });
            expect(mocks.auditionStop).toHaveBeenCalledTimes(1);
        });

        it('a newer exclusive gesture retires the armed hover before its timer can dispatch a note', () => {
            vi.useFakeTimers();
            const { canvas } = renderRoll({ notePreviewEnabled: true });
            fireEvent.mouseMove(canvas, { clientX: 100, clientY: yForPitch(60) });
            const exclusive = mocks.previewEngine?.beginExclusiveAudioPreviewIntent();
            expect(exclusive?.isCurrent()).toBe(true);
            act(() => {
                vi.advanceTimersByTime(1_000);
            });
            expect(mocks.playAuditionNote).not.toHaveBeenCalled();
            expect(exclusive?.isCurrent()).toBe(true);
        });

        it('moving off the note before the debounce fires cancels the preview', () => {
            vi.useFakeTimers();
            const { canvas } = renderRoll({ notePreviewEnabled: true });

            fireEvent.mouseMove(canvas, { clientX: 100, clientY: yForPitch(60) });
            fireEvent.mouseMove(canvas, { clientX: 300, clientY: yForPitch(60) });

            act(() => {
                vi.advanceTimersByTime(1000);
            });
            expect(mocks.playAuditionNote).not.toHaveBeenCalled();
        });

        it('unmounting during the 200ms debounce cancels the pending preview', () => {
            vi.useFakeTimers();
            const { canvas, unmount } = renderRoll({ notePreviewEnabled: true });

            fireEvent.mouseMove(canvas, { clientX: 100, clientY: yForPitch(60) });
            unmount();

            // The debounce must die with the editor: firing it after unmount
            // auditions a note into an editor that no longer exists.
            act(() => {
                vi.advanceTimersByTime(1000);
            });
            expect(mocks.playAuditionNote).not.toHaveBeenCalled();
        });

        it('unmounting while the hover audition sounds stops it and cancels the auto-stop', () => {
            vi.useFakeTimers();
            const { canvas, unmount } = renderRoll({ notePreviewEnabled: true });

            fireEvent.mouseMove(canvas, { clientX: 100, clientY: yForPitch(60) });
            act(() => {
                vi.advanceTimersByTime(200);
            });
            expect(mocks.playAuditionNote).toHaveBeenCalledTimes(1);

            unmount();
            // The clip view closed before the 500ms auto-stop: the unmount
            // cleanup ends the note instead of leaving it sounding with no
            // visible source.
            expect(mocks.auditionStop).toHaveBeenCalledTimes(1);

            act(() => {
                vi.advanceTimersByTime(1000);
            });
            // The auto-stop timer was cancelled too: exactly one stop, ever.
            expect(mocks.auditionStop).toHaveBeenCalledTimes(1);
        });
    });

    describe('keyboard editing', () => {
        // `fireEvent.keyDown` returns false exactly when a handler called
        // preventDefault, which is how the global shortcut layer learns the
        // focused piano roll consumed the key.
        describe('claiming consumed keys from the global shortcut layer', () => {
            it.each([
                ['Delete with a note selected', { key: 'Delete' }, { selectedNoteIds: new Set(['n1']) }],
                ['Backspace with a note selected', { key: 'Backspace' }, { selectedNoteIds: new Set(['n1']) }],
                ['Delete with nothing selected', { key: 'Delete' }, {}],
                ['Backspace with nothing selected', { key: 'Backspace' }, {}],
                ['cmd+A', { key: 'a', metaKey: true }, {}],
                ['cmd+D', { key: 'd', metaKey: true }, { selectedNoteIds: new Set(['n1']) }],
                ['ArrowRight nudge with a note selected', { key: 'ArrowRight' }, { selectedNoteIds: new Set(['n1']) }],
                ['ArrowUp transpose with a note selected', { key: 'ArrowUp' }, { selectedNoteIds: new Set(['n1']) }],
                ['Enter in step input', { key: 'Enter' }, { stepInput: true }],
                ['ctrl+Space in step input', { key: ' ', ctrlKey: true }, { stepInput: true }],
                ['velocity digit in step input', { key: '5' }, { stepInput: true }],
            ] as const)('%s is claimed', (_name, key, overrides) => {
                const { canvas } = renderRoll(overrides);

                expect(fireEvent.keyDown(canvas, key)).toBe(false);
            });

            it.each([
                ['cmd+Z undo', { key: 'z', metaKey: true }],
                ['cmd+shift+Z redo', { key: 'z', metaKey: true, shiftKey: true }],
                ['Space transport toggle', { key: ' ' }],
                ['cmd+S save', { key: 's', metaKey: true }],
            ] as const)('%s is left to the global layer', (_name, key) => {
                const { canvas } = renderRoll({ selectedNoteIds: new Set(['n1']) });

                expect(fireEvent.keyDown(canvas, key)).toBe(true);
            });
        });

        it('Delete removes the selected notes across clips and clears the selection', () => {
            const { canvas } = renderRoll({
                selectedNoteIds: new Set(['n1', 'n2']),
                openedClipNotes: { 'clip-2': [makeNote('n2', 62, 1, 1)] },
            });

            fireEvent.keyDown(canvas, { key: 'Delete' });

            expect(mocks.removeMidiNote).toHaveBeenCalledWith('clip-1', 'n1');
            expect(mocks.removeMidiNote).toHaveBeenCalledWith('clip-2', 'n2');
            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                'Delete 2 notes',
                expect.any(Function),
                expect.any(Function)
            );
            expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set());
        });

        it('cmd+A selects every note including other opened clips', () => {
            const { canvas } = renderRoll({
                openedClipNotes: { 'clip-2': [makeNote('n2', 62, 1, 1)] },
            });

            fireEvent.keyDown(canvas, { key: 'a', metaKey: true });

            expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set(['n1', 'n2']));
        });

        it('cmd+D duplicates the selection forward by its span', () => {
            const original = makeExpressiveNote('n1', 60, 2, 2);
            const { canvas } = renderRoll({ notes: [original], selectedNoteIds: new Set(['n1']) });

            fireEvent.keyDown(canvas, { key: 'd', metaKey: true });

            // n1 spans beats 2–4 → copy starts at 2 + 2
            expect(mocks.batchAddMidiNotes).toHaveBeenCalledWith('clip-1', [
                { ...original, id: undefined, startBeat: 4 },
            ]);
            const copyId = mocks.batchAddMidiNotes.mock.results[0]?.value[0].id;
            expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set([copyId]));
            const undo = mocks.pushUndoEntry.mock.calls[0]?.[1] as () => void;
            undo();
            expect(mocks.removeNotesByIds).toHaveBeenCalledWith('clip-1', [copyId]);
        });

        it('arrow keys nudge and transpose the selection', () => {
            const { canvas } = renderRoll({ selectedNoteIds: new Set(['n1']) });

            fireEvent.keyDown(canvas, { key: 'ArrowRight' });
            expect(mocks.moveMidiNote).toHaveBeenLastCalledWith('clip-1', 'n1', 60, 3);

            fireEvent.keyDown(canvas, { key: 'ArrowUp' });
            expect(mocks.moveMidiNote).toHaveBeenLastCalledWith('clip-1', 'n1', 61, 2);

            fireEvent.keyDown(canvas, { key: 'ArrowUp', shiftKey: true });
            expect(mocks.moveMidiNote).toHaveBeenLastCalledWith('clip-1', 'n1', 72, 2);
        });

        it('L applies legato to the selected notes and undo restores the whole prior notes', () => {
            const before = {
                ...makeNote('n1', 60, 2, 4),
                expression: { pressure: [{ offsetBeats: 3, value: 90 }] },
            };
            const after = { ...before, duration: 2, expression: undefined };
            mocks.getNotesForClip.mockReturnValueOnce([before]).mockReturnValueOnce([after]);
            const { canvas } = renderRoll({ selectedNoteIds: new Set(['n1']) });

            fireEvent.keyDown(canvas, { key: 'l' });

            expect(mocks.legatoNotes).toHaveBeenCalledWith('clip-1', ['n1']);
            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                'Legato notes',
                expect.any(Function),
                expect.any(Function)
            );
            const undo = mocks.pushUndoEntry.mock.calls[0]?.[1] as () => void;
            undo();
            expect(mocks.replaceMidiNotesIfUnchanged).toHaveBeenLastCalledWith('clip-1', [
                { expected: after, replacement: before },
            ]);
            const redo = mocks.pushUndoEntry.mock.calls[0]?.[2] as () => void;
            redo();
            expect(mocks.replaceMidiNotesIfUnchanged).toHaveBeenLastCalledWith('clip-1', [
                { expected: before, replacement: after },
            ]);
        });

        it('J does not join when only one note is selected', () => {
            const { canvas } = renderRoll({ selectedNoteIds: new Set(['n1']) });

            fireEvent.keyDown(canvas, { key: 'j' });

            expect(mocks.joinNotes).not.toHaveBeenCalled();
        });

        it('J joins the selection when at least two notes are selected', () => {
            const twoNotes = [makeNote('n1', 60, 2, 2), makeNote('n3', 60, 4, 2)];
            const { canvas } = renderRoll({ notes: twoNotes, selectedNoteIds: new Set(['n1', 'n3']) });
            fireEvent.keyDown(canvas, { key: 'j' });
            expect(mocks.joinNotes).toHaveBeenCalledWith('clip-1', expect.arrayContaining(['n1', 'n3']));
            expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set());
        });

        it('shift+S splits the selected notes at the transport playhead', () => {
            const { canvas } = renderRoll({ selectedNoteIds: new Set(['n1']) });

            fireEvent.keyDown(canvas, { key: 'S', shiftKey: true });

            expect(mocks.splitNoteAtBeat).toHaveBeenCalledWith('clip-1', ['n1'], 2.5);
            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                'Split notes at cursor',
                expect.any(Function),
                expect.any(Function)
            );
            expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set());
        });

        // Issue #3665. The transport playhead is an arrangement beat while MIDI
        // note starts are clip-relative, so the split beat is the playhead
        // pushed through the inverse of the scheduling projection
        // (`iterationStartBeat + storedBeat - midiOffsetBeats`). These specs
        // assert the note segments the owner ends up with, not the transform
        // call: the mock transform splits exactly like the real one, so a
        // wrongly converted beat shows up as wrong or missing segments.
        describe('shift+S split beat in a placed clip (issue #3665)', () => {
            type ClipFixture = {
                id: string;
                type: string;
                startBeat: number;
                endBeat: number;
                midiOffsetBeats?: number;
                loopEnabled?: boolean;
                loopLength?: number;
            };

            /** Replaces clip-1's arrangement placement; the default spans beats 0 to 64. */
            const placeClip = (placement: Omit<ClipFixture, 'id' | 'type'> = { startBeat: 0, endBeat: 64 }): void => {
                const [primaryTrack] = mocks.trackState.tracks;
                if (primaryTrack) {
                    primaryTrack.clips = [{ id: 'clip-1', type: 'midi', ...placement }];
                }
            };

            /**
             * A note store that the split transform mock reads and writes
             * through, mirroring `splitNoteAtBeat`'s contract: each selected
             * note strictly spanning the beat becomes a left half that keeps
             * the id and a right half starting at the beat.
             */
            const installNoteStore = (clipId: string, notes: Note[]): { current: Note[] } => {
                const store: { current: Note[] } = { current: structuredClone(notes) };
                mocks.getNotesForClip.mockImplementation((queried: string) =>
                    queried === clipId ? structuredClone(store.current) : []
                );
                mocks.setNotesForClip.mockImplementation((queried: string, next: Note[]) => {
                    if (queried === clipId) {
                        store.current = structuredClone(next);
                    }
                });
                mocks.splitNoteAtBeat.mockImplementation((queried: string, ids: string[], beat: number) => {
                    if (queried !== clipId) {
                        return;
                    }
                    const selected = new Set(ids);
                    const result: Note[] = [];
                    for (const note of store.current) {
                        if (
                            !selected.has(note.id) ||
                            beat <= note.startBeat ||
                            beat >= note.startBeat + note.duration
                        ) {
                            result.push(note);
                            continue;
                        }
                        result.push({ ...note, duration: beat - note.startBeat });
                        result.push({
                            id: `${note.id}-right`,
                            pitch: note.pitch,
                            startBeat: beat,
                            duration: note.startBeat + note.duration - beat,
                            velocity: note.velocity,
                        });
                    }
                    store.current = result;
                });
                return store;
            };

            afterEach(() => {
                mocks.splitNoteAtBeat.mockReset();
                mocks.setNotesForClip.mockReset();
                mocks.getNotesForClip.mockReset();
                placeClip();
            });

            it('translates the playhead into a clip placed away from beat zero', () => {
                placeClip({ startBeat: 8, endBeat: 12 });
                const store = installNoteStore('clip-1', [makeNote('n1', 60, 1, 3)]);
                mocks.captureGestureBeat.mockReturnValue(10);
                const { canvas } = renderRoll({ notes: store.current, selectedNoteIds: new Set(['n1']) });

                fireEvent.keyDown(canvas, { key: 'S', shiftKey: true });

                // Playhead 10 over clip [8, 12) is clip-relative beat 2, so the
                // note spanning [1, 4) becomes [1, 2) and [2, 4).
                expect(store.current).toEqual([
                    { id: 'n1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 },
                    { id: 'n1-right', pitch: 60, startBeat: 2, duration: 2, velocity: 100 },
                ]);
                const redo = mocks.pushUndoEntry.mock.calls[0]?.[2];
                expect(redo).toBeTypeOf('function');
                redo?.();
                expect(mocks.restoreMidiNoteMembershipIfUnchanged).toHaveBeenLastCalledWith([
                    {
                        clipId: 'clip-1',
                        expected: [makeNote('n1', 60, 1, 3)],
                        replacement: [
                            { id: 'n1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 },
                            { id: 'n1-right', pitch: 60, startBeat: 2, duration: 2, velocity: 100 },
                        ],
                    },
                ]);
                expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set());
            });

            it('wraps the playhead through the clip loop and restores the media offset', () => {
                placeClip({ startBeat: 4, endBeat: 16, loopEnabled: true, loopLength: 4, midiOffsetBeats: 2 });
                const store = installNoteStore('clip-1', [makeNote('n1', 60, 3, 3)]);
                mocks.captureGestureBeat.mockReturnValue(10);
                const { canvas } = renderRoll({ notes: store.current, selectedNoteIds: new Set(['n1']) });

                fireEvent.keyDown(canvas, { key: 'S', shiftKey: true });

                // Forward projection: stored beat 4 - offset 2 = 2 beats into
                // iteration 1 (iteration start 4 + one 4-beat loop = 8), so the
                // note sounds at arrangement beat 10 and the playhead maps back
                // to stored beat 4, where [3, 6) splits.
                expect(store.current).toEqual([
                    { id: 'n1', pitch: 60, startBeat: 3, duration: 1, velocity: 100 },
                    { id: 'n1-right', pitch: 60, startBeat: 4, duration: 2, velocity: 100 },
                ]);
            });

            it('does not split when the playhead sits before the visible clip', () => {
                placeClip({ startBeat: 8, endBeat: 12 });
                const store = installNoteStore('clip-1', [makeNote('n1', 60, 1, 3)]);
                mocks.captureGestureBeat.mockReturnValue(5);
                const { canvas } = renderRoll({ notes: store.current, selectedNoteIds: new Set(['n1']) });

                fireEvent.keyDown(canvas, { key: 'S', shiftKey: true });

                expect(mocks.splitNoteAtBeat).not.toHaveBeenCalled();
                expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
                expect(store.current).toEqual([makeNote('n1', 60, 1, 3)]);
                expect(setSelectedNoteIds).not.toHaveBeenCalled();
            });

            it('does not split when the playhead sits at the clip end', () => {
                placeClip({ startBeat: 8, endBeat: 12 });
                const store = installNoteStore('clip-1', [makeNote('n1', 60, 1, 3)]);
                mocks.captureGestureBeat.mockReturnValue(12);
                const { canvas } = renderRoll({ notes: store.current, selectedNoteIds: new Set(['n1']) });

                fireEvent.keyDown(canvas, { key: 'S', shiftKey: true });

                expect(mocks.splitNoteAtBeat).not.toHaveBeenCalled();
                expect(store.current).toEqual([makeNote('n1', 60, 1, 3)]);
            });
        });

        it('step-input keys drive the step recorder', () => {
            const { canvas } = renderRoll({ stepInput: true });

            fireEvent.keyDown(canvas, { key: 'ArrowRight' });
            expect(mocks.stepRecordAdvance).toHaveBeenCalledTimes(1);

            fireEvent.keyDown(canvas, { key: 'ArrowLeft' });
            expect(mocks.stepRecordRetreat).toHaveBeenCalledTimes(1);

            fireEvent.keyDown(canvas, { key: 'ArrowUp' });
            expect(mocks.stepRecordStepUp).toHaveBeenCalledTimes(1);

            fireEvent.keyDown(canvas, { key: 'ArrowDown' });
            expect(mocks.stepRecordStepDown).toHaveBeenCalledTimes(1);

            fireEvent.keyDown(canvas, { key: ' ', ctrlKey: true });
            expect(mocks.stepRecordNoteOn).toHaveBeenCalledWith(62);
            expect(mocks.stepRecordNoteOff).toHaveBeenCalledWith(62);
        });

        it('velocity preset digits set velocity on the selection in step-input mode', () => {
            const { canvas } = renderRoll({ stepInput: true, selectedNoteIds: new Set(['n1']) });

            fireEvent.keyDown(canvas, { key: '5' });

            expect(mocks.setNoteVelocity).toHaveBeenCalledWith('clip-1', 'n1', 90);
            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                'Set velocity',
                expect.any(Function),
                expect.any(Function)
            );
        });

        it('velocity preset digits set velocity on cross-clip selection in their respective owner clips', () => {
            const { canvas } = renderRoll({
                stepInput: true,
                selectedNoteIds: new Set(['n1', 'n2']),
                openedClipNotes: {
                    'clip-2': [makeNote('n2', 65, 4, 2, 80)],
                },
            });

            fireEvent.keyDown(canvas, { key: '5' });

            expect(mocks.setNoteVelocity).toHaveBeenCalledWith('clip-1', 'n1', 90);
            expect(mocks.setNoteVelocity).toHaveBeenCalledWith('clip-2', 'n2', 90);
            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                'Set velocity',
                expect.any(Function),
                expect.any(Function)
            );

            // The undo/redo closures must act on each note's own owner clip, not
            // the primary clip — invoke them and assert against the real targets.
            mocks.setNoteVelocity.mockClear();
            const undoFn = mocks.pushUndoEntry.mock.calls[0]?.[1];
            undoFn();
            expect(mocks.setNoteVelocity).toHaveBeenCalledWith('clip-1', 'n1', 100);
            expect(mocks.setNoteVelocity).toHaveBeenCalledWith('clip-2', 'n2', 80);

            mocks.setNoteVelocity.mockClear();
            const redoFn = mocks.pushUndoEntry.mock.calls[0]?.[2];
            redoFn();
            expect(mocks.setNoteVelocity).toHaveBeenCalledWith('clip-1', 'n1', 90);
            expect(mocks.setNoteVelocity).toHaveBeenCalledWith('clip-2', 'n2', 90);
        });
    });

    // Issue #2425. The clip slot's "New notes go to" list is a promise about
    // WHERE new notes land, so every creation gesture — and the
    // undo/redo closures that retract and replay it — must address the focused
    // clip, not the primary one. A focus whose clip is no longer open, and an
    // unset focusedClipId, both fall back to the primary clip.
    describe('focused-clip routing of note creation', () => {
        const focusedOnSecondary = {
            focusedClipId: 'clip-2',
            openedClipNotes: { 'clip-2': [] },
        };

        it('step-input click lands the note in the focused clip and undoes and redoes there', () => {
            const { canvas } = renderRoll({ ...focusedOnSecondary, stepInput: true, stepBeat: 4 });

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70) });

            expect(mocks.addMidiNote).toHaveBeenCalledWith('clip-2', 70, 4, 1, PREFERRED_DEFAULT_VELOCITY);
            const createdId = mocks.addMidiNote.mock.results[0]?.value.id;
            const undoFn = mocks.pushUndoEntry.mock.calls[0]?.[1];
            undoFn();
            expect(mocks.removeMidiNote).toHaveBeenCalledWith('clip-2', createdId);
            const redoFn = mocks.pushUndoEntry.mock.calls[0]?.[2];
            redoFn();
            // Redo re-inserts the created note object itself — same id, not a
            // fresh reconstruction (#3664).
            expect(mocks.setNotesForClip).toHaveBeenCalledWith(
                'clip-2',
                expect.arrayContaining([expect.objectContaining({ id: createdId, pitch: 70, startBeat: 4 })])
            );
        });

        it('chord stamp lands the chord in the focused clip and undoes and redoes there', () => {
            mocks.stampChord.mockReturnValue([{ id: 'ch1' }, { id: 'ch2' }]);
            const { canvas } = renderRoll({ ...focusedOnSecondary, chordMode: true, chordType: 'min7' });

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70) });
            expect(mocks.stampChord).not.toHaveBeenCalled();
            fireEvent.mouseUp(canvas, { clientX: 45, clientY: yForPitch(70) });

            expect(mocks.stampChord).toHaveBeenCalledWith('clip-2', 70, 1, 1, PREFERRED_DEFAULT_VELOCITY, 'min7');
            const undoFn = mocks.pushUndoEntry.mock.calls[0]?.[1];
            undoFn();
            expect(mocks.removeNotesByIds).toHaveBeenCalledWith('clip-2', ['ch1', 'ch2']);
            const redoFn = mocks.pushUndoEntry.mock.calls[0]?.[2];
            redoFn();
            // Redo re-inserts the created chord notes themselves — same ids,
            // not a fresh re-stamp (#3664).
            expect(mocks.setNotesForClip).toHaveBeenCalledWith(
                'clip-2',
                expect.arrayContaining([expect.objectContaining({ id: 'ch1' }), expect.objectContaining({ id: 'ch2' })])
            );
        });

        it('click without drag stamps into the focused clip and undoes and redoes there', () => {
            const { canvas } = renderRoll(focusedOnSecondary);

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70) });
            fireEvent.mouseUp(canvas, { clientX: 45, clientY: yForPitch(70) });

            expect(mocks.addMidiNote).toHaveBeenCalledWith('clip-2', 70, 1, 1, PREFERRED_DEFAULT_VELOCITY);
            const createdId = mocks.addMidiNote.mock.results[0]?.value.id;
            const undoFn = mocks.pushUndoEntry.mock.calls[0]?.[1];
            undoFn();
            expect(mocks.removeMidiNote).toHaveBeenCalledWith('clip-2', createdId);
            const redoFn = mocks.pushUndoEntry.mock.calls[0]?.[2];
            redoFn();
            // Redo re-inserts the created note object itself — same id, not a
            // fresh reconstruction (#3664).
            expect(mocks.setNotesForClip).toHaveBeenCalledWith(
                'clip-2',
                expect.arrayContaining([expect.objectContaining({ id: createdId, pitch: 70, startBeat: 1 })])
            );
        });

        it('paint adds each crossed cell once to the focused clip, deduping against its list, and undoes and redoes there', () => {
            // The focused clip already owns a note at beat 2, and the add mock
            // appends into that same live list — the store subscription the
            // real component sees — so both a pre-existing note and the notes
            // created mid-gesture must stop the brush from re-adding a cell.
            const focusedNotes: Note[] = [makeNote('existing-2', 70, 2, 1)];
            const { canvas } = renderRoll({
                focusedClipId: 'clip-2',
                openedClipNotes: { 'clip-2': focusedNotes },
                paintMode: true,
                notes: [],
            });
            mocks.addMidiNote.mockImplementation((_clipId, pitch, startBeat, duration, velocity) => {
                const note = { id: mocks.nextId(), pitch, startBeat, duration, velocity };
                focusedNotes.push(note);
                return note;
            });

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70) });
            fireEvent.mouseMove(canvas, { clientX: 125, clientY: yForPitch(70) });
            fireEvent.mouseMove(canvas, { clientX: 45, clientY: yForPitch(70) });

            // Beat 1 (mousedown) and beat 3 (drag) once each; beat 2
            // pre-existed, and the back-pass over all three cells adds
            // nothing.
            expect(mocks.addMidiNote.mock.calls.map((call) => call[2])).toEqual([1, 3]);
            for (const call of mocks.addMidiNote.mock.calls) {
                expect(call[0]).toBe('clip-2');
            }

            fireEvent.mouseUp(canvas, { clientX: 45, clientY: yForPitch(70) });
            const paintedIds = mocks.addMidiNote.mock.results.map((result) => result.value.id);
            const paintEntry = mocks.pushUndoEntry.mock.calls.find((call) => String(call[0]).startsWith('Paint '));
            if (!paintEntry) {
                throw new Error('paint gesture pushed no undo entry');
            }
            paintEntry[1]();
            for (const id of paintedIds) {
                expect(mocks.removeMidiNote).toHaveBeenCalledWith('clip-2', id);
            }
            // Redo re-inserts the painted note objects themselves — same ids,
            // same beats, not fresh reconstructions (#3664).
            paintEntry[2]();
            expect(mocks.setNotesForClip).toHaveBeenCalledWith(
                'clip-2',
                expect.arrayContaining([
                    expect.objectContaining({ id: paintedIds[0], pitch: 70, startBeat: 1 }),
                    expect.objectContaining({ id: paintedIds[1], pitch: 70, startBeat: 3 }),
                ])
            );
        });

        it('a focused clip that is no longer open falls back to the primary clip', () => {
            // The multi-selection can drop the focused clip while the primary
            // stays open (deselected or deleted in the arrangement). Routing
            // into the stale clip would hide every created note, so every
            // gesture must fall back to the primary.
            const staleFocus = { focusedClipId: 'clip-gone', openedClipNotes: { 'clip-2': [] } };

            const stamp = renderRoll({ ...staleFocus, notes: [] });
            fireEvent.mouseDown(stamp.canvas, { clientX: 45, clientY: yForPitch(70) });
            fireEvent.mouseUp(stamp.canvas, { clientX: 45, clientY: yForPitch(70) });
            expect(mocks.addMidiNote).toHaveBeenLastCalledWith('clip-1', 70, 1, 1, PREFERRED_DEFAULT_VELOCITY);

            // Paint dedupe must read the fallback target's list — the
            // primary's — including notes created earlier in the gesture.
            const primaryNotes: Note[] = [makeNote('p-primary', 70, 2, 1)];
            cleanup();
            mocks.addMidiNote.mockClear();
            const paint = renderRoll({ ...staleFocus, paintMode: true, notes: primaryNotes });
            mocks.addMidiNote.mockImplementation((_clipId, pitch, startBeat, duration, velocity) => {
                const note = { id: mocks.nextId(), pitch, startBeat, duration, velocity };
                primaryNotes.push(note);
                return note;
            });
            fireEvent.mouseDown(paint.canvas, { clientX: 45, clientY: yForPitch(70) });
            fireEvent.mouseMove(paint.canvas, { clientX: 125, clientY: yForPitch(70) });
            fireEvent.mouseMove(paint.canvas, { clientX: 45, clientY: yForPitch(70) });
            expect(mocks.addMidiNote.mock.calls.map((call) => call[2])).toEqual([1, 3]);
            for (const call of mocks.addMidiNote.mock.calls) {
                expect(call[0]).toBe('clip-1');
            }
        });

        it('the pending-stamp preview sounds the focused clip’s own track instrument', () => {
            // clip-2 lives on track-2 in the track fixture; since the stamp
            // will land in clip-2, its mousedown preview must sound track-2,
            // not the primary clip's instrument.
            const { canvas } = renderRoll(focusedOnSecondary);

            fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70) });

            expect(mocks.playAuditionNote).toHaveBeenCalledWith('track-2', 70, PREFERRED_DEFAULT_VELOCITY);
        });

        it('with no focused clip, every creation gesture still targets the primary clip', () => {
            // Identity with the pre-selector behaviour: an unset focusedClipId
            // is the single-clip case, and nothing about it may change.
            const stamp = renderRoll({ notes: [] });
            fireEvent.mouseDown(stamp.canvas, { clientX: 45, clientY: yForPitch(70) });
            fireEvent.mouseUp(stamp.canvas, { clientX: 45, clientY: yForPitch(70) });
            expect(mocks.addMidiNote).toHaveBeenLastCalledWith('clip-1', 70, 1, 1, PREFERRED_DEFAULT_VELOCITY);

            cleanup();
            const step = renderRoll({ notes: [], stepInput: true, stepBeat: 4 });
            fireEvent.mouseDown(step.canvas, { clientX: 45, clientY: yForPitch(70) });
            expect(mocks.addMidiNote).toHaveBeenLastCalledWith('clip-1', 70, 4, 1, PREFERRED_DEFAULT_VELOCITY);

            cleanup();
            mocks.stampChord.mockReturnValue([{ id: 'ch1' }]);
            const chord = renderRoll({ notes: [], chordMode: true, chordType: 'min7' });
            fireEvent.mouseDown(chord.canvas, { clientX: 45, clientY: yForPitch(70) });
            fireEvent.mouseUp(chord.canvas, { clientX: 45, clientY: yForPitch(70) });
            expect(mocks.stampChord).toHaveBeenLastCalledWith('clip-1', 70, 1, 1, PREFERRED_DEFAULT_VELOCITY, 'min7');

            cleanup();
            const paint = renderRoll({ notes: [], paintMode: true });
            fireEvent.mouseDown(paint.canvas, { clientX: 45, clientY: yForPitch(70) });
            expect(mocks.addMidiNote).toHaveBeenLastCalledWith('clip-1', 70, 1, 1, PREFERRED_DEFAULT_VELOCITY);
        });
    });

    describe('cross-clip audition', () => {
        it('auditioning a secondary-clip note plays through its own track instrument on mousedown', () => {
            const { canvas } = renderRoll({
                openedClipNotes: {
                    'clip-2': [makeNote('n2', 65, 4, 2, 80)],
                },
            });

            fireEvent.mouseDown(canvas, { clientX: 180, clientY: yForPitch(65) });

            expect(mocks.playAuditionNote).toHaveBeenCalledWith('track-2', 65, 80);
        });

        it('hovering a secondary-clip note plays the preview through its own track instrument', () => {
            vi.useFakeTimers();
            const { canvas } = renderRoll({
                notePreviewEnabled: true,
                openedClipNotes: {
                    'clip-2': [makeNote('n2', 65, 4, 2, 80)],
                },
            });

            fireEvent.mouseMove(canvas, { clientX: 180, clientY: yForPitch(65) });
            expect(mocks.playAuditionNote).not.toHaveBeenCalled();

            act(() => {
                vi.advanceTimersByTime(200);
            });

            const group = mocks.playAuditionNote.mock.calls[0]?.[3];
            expect(group?.isCurrent()).toBe(true);
            expect(mocks.playAuditionNote).toHaveBeenCalledWith('track-2', 65, 80, group);
        });
    });

    describe('double-click and context menu', () => {
        const stubPlatform = (platform: string): void => {
            vi.stubGlobal('navigator', { ...window.navigator, platform });
        };

        it('double-clicking a note deletes it with an undo entry', () => {
            const { canvas } = renderRoll();

            fireEvent.doubleClick(canvas, { clientX: 100, clientY: yForPitch(60) });

            expect(mocks.removeMidiNote).toHaveBeenCalledWith('clip-1', 'n1');
            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                'Delete MIDI note',
                expect.any(Function),
                expect.any(Function)
            );
        });

        describe('double-click on empty grid', () => {
            // Empty cell: pitch 70, x = 45px -> beat 1. The stamp lands as a note the
            // store then feeds back through `notes`, as it does in the app.
            const click = (canvas: HTMLElement, detail: number): void => {
                fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70), detail });
                fireEvent.mouseUp(canvas, { clientX: 45, clientY: yForPitch(70), detail });
            };
            const stampedNote = (): Note => {
                const call = mocks.addMidiNote.mock.results[0]?.value as Note | undefined;
                if (!call) {
                    throw new Error('The first click stamped no note.');
                }
                return call;
            };

            it('keeps the note its first click stamped, with one Draw MIDI note undo entry', () => {
                const args = buildArgs({ notes: [] });
                const view = render(<Harness args={args} />);
                const canvas = screen.getByLabelText('piano-roll-test-surface');

                click(canvas, 1);
                view.rerender(<Harness args={{ ...args, notes: [stampedNote()] }} />);
                click(canvas, 2);
                fireEvent.doubleClick(canvas, { clientX: 45, clientY: yForPitch(70), detail: 2 });

                expect(mocks.addMidiNote).toHaveBeenCalledTimes(1);
                expect(mocks.removeMidiNote).not.toHaveBeenCalled();
                expect(mocks.moveMidiNote).not.toHaveBeenCalled();
                expect(mocks.pushUndoEntry).toHaveBeenCalledTimes(1);
                expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                    'Draw MIDI note',
                    expect.any(Function),
                    expect.any(Function)
                );
            });

            it('still deletes a note that existed before the double-click began', () => {
                const { canvas } = renderRoll({ notes: [makeNote('old', 70, 1, 1)] });

                fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70), detail: 1 });
                fireEvent.mouseUp(canvas, { clientX: 45, clientY: yForPitch(70), detail: 1 });
                fireEvent.mouseDown(canvas, { clientX: 45, clientY: yForPitch(70), detail: 2 });
                fireEvent.mouseUp(canvas, { clientX: 45, clientY: yForPitch(70), detail: 2 });
                fireEvent.doubleClick(canvas, { clientX: 45, clientY: yForPitch(70), detail: 2 });

                expect(mocks.addMidiNote).not.toHaveBeenCalled();
                expect(mocks.removeMidiNote).toHaveBeenCalledWith('clip-1', 'old');
            });

            it('deletes a pre-existing note in another cell than the one the first click stamped', () => {
                const args = buildArgs({ notes: [makeNote('old', 60, 4, 2)] });
                const view = render(<Harness args={args} />);
                const canvas = screen.getByLabelText('piano-roll-test-surface');

                click(canvas, 1);
                view.rerender(<Harness args={{ ...args, notes: [makeNote('old', 60, 4, 2), stampedNote()] }} />);
                fireEvent.mouseDown(canvas, { clientX: 200, clientY: yForPitch(60), detail: 2 });
                fireEvent.mouseUp(canvas, { clientX: 200, clientY: yForPitch(60), detail: 2 });
                fireEvent.doubleClick(canvas, { clientX: 200, clientY: yForPitch(60), detail: 2 });

                expect(mocks.removeMidiNote).toHaveBeenCalledWith('clip-1', 'old');
            });

            it('keeps the note a paint-mode first click creates', () => {
                const args = buildArgs({ notes: [], paintMode: true });
                const view = render(<Harness args={args} />);
                const canvas = screen.getByLabelText('piano-roll-test-surface');

                click(canvas, 1);
                view.rerender(<Harness args={{ ...args, notes: [stampedNote()] }} />);
                click(canvas, 2);
                fireEvent.doubleClick(canvas, { clientX: 45, clientY: yForPitch(70), detail: 2 });

                expect(mocks.addMidiNote).toHaveBeenCalledTimes(1);
                expect(mocks.removeMidiNote).not.toHaveBeenCalled();
            });

            it('keeps the chord root a chord-mode first click creates', () => {
                const root = makeNote('chord-root', 70, 1, 1);
                mocks.stampChord.mockReturnValue([root, makeNote('chord-third', 74, 1, 1)]);
                const args = buildArgs({ notes: [], chordMode: true });
                const view = render(<Harness args={args} />);
                const canvas = screen.getByLabelText('piano-roll-test-surface');

                click(canvas, 1);
                view.rerender(<Harness args={{ ...args, notes: [root, makeNote('chord-third', 74, 1, 1)] }} />);
                click(canvas, 2);
                fireEvent.doubleClick(canvas, { clientX: 45, clientY: yForPitch(70), detail: 2 });

                expect(mocks.stampChord).toHaveBeenCalledTimes(1);
                expect(mocks.removeMidiNote).not.toHaveBeenCalled();
            });

            it('deletes a same-pitch pre-existing note at a different beat than the stamped cell', () => {
                const args = buildArgs({ notes: [makeNote('old', 70, 4, 2)] });
                const view = render(<Harness args={args} />);
                const canvas = screen.getByLabelText('piano-roll-test-surface');

                click(canvas, 1);
                view.rerender(<Harness args={{ ...args, notes: [makeNote('old', 70, 4, 2), stampedNote()] }} />);
                fireEvent.mouseDown(canvas, { clientX: 200, clientY: yForPitch(70), detail: 2 });
                fireEvent.mouseUp(canvas, { clientX: 200, clientY: yForPitch(70), detail: 2 });
                fireEvent.doubleClick(canvas, { clientX: 200, clientY: yForPitch(70), detail: 2 });

                expect(mocks.removeMidiNote).toHaveBeenCalledWith('clip-1', 'old');
            });

            it('deletes a note stamped by an earlier, separate click when it is double-clicked later', () => {
                const args = buildArgs({ notes: [] });
                const view = render(<Harness args={args} />);
                const canvas = screen.getByLabelText('piano-roll-test-surface');

                click(canvas, 1);
                const stamped = stampedNote();
                view.rerender(<Harness args={{ ...args, notes: [stamped] }} />);
                click(canvas, 1);
                fireEvent.doubleClick(canvas, { clientX: 45, clientY: yForPitch(70), detail: 2 });

                expect(mocks.removeMidiNote).toHaveBeenCalledWith('clip-1', stamped.id);
            });
        });

        it('keeps a frozen-take stamp whose redisplayed beat drifts from the stamped beat', () => {
            // A frozen take stores the row at a source beat and redisplays it through the
            // clip start, so on a non-dyadic grid the displayed beat misses the stamped one by an ulp.
            const clipStart = 4;
            const frozenProjection = {
                notes: [],
                baseOccurrences: [],
                baseControllers: [],
                basePitchBends: [],
                frozenControllers: [],
                frozenPitchBends: [],
                baseNotes: [],
                baseOwnersByViewId: new Map(),
                ownersByViewId: new Map(),
                coveredWindows: [{ startBeat: 0, endBeat: 8 }],
                takeRowRoomBeats: () => Infinity,
                insertOwnerAtBeat: () => ({
                    laneId: 'lane',
                    takeId: 'take',
                    sourceClipId: 'source',
                    sourceBeat: 9.5,
                    recordingPassIndex: 0,
                    slotPresent: true,
                }),
            };
            const args = buildArgs({
                notes: [],
                gridSnap: 1 / 3,
                takeProjections: new Map([['clip-1', frozenProjection]]),
            });
            const view = render(<Harness args={args} />);
            const canvas = screen.getByLabelText('piano-roll-test-surface');

            fireEvent.mouseDown(canvas, { clientX: 55, clientY: yForPitch(70), detail: 1 });
            fireEvent.mouseUp(canvas, { clientX: 55, clientY: yForPitch(70), detail: 1 });
            expect(executeUserAppAction).toHaveBeenCalledWith({
                type: 'replaceOriginalMidiTakeRow',
                payload: expect.objectContaining({
                    replacement: expect.objectContaining({ startBeat: 9.5, pitch: 70 }),
                }),
            });
            const stampedBeat = 4 * (1 / 3);
            const redisplayed = clipStart + stampedBeat - clipStart;
            expect(redisplayed).not.toBe(stampedBeat);
            const feedback = {
                ...makeNote('view-stamped', 70, redisplayed, 1 / 3),
                recordingPassIndex: 0,
            };
            const withStamp = {
                ...frozenProjection,
                notes: [feedback],
                ownersByViewId: new Map([
                    [
                        feedback.id,
                        {
                            laneId: 'lane',
                            takeId: 'take',
                            sourceClipId: 'source',
                            sourceEntryBeat: 9.5,
                            row: feedback,
                            occurrenceIndex: 0,
                            displayedStartBeat: redisplayed,
                            displayedDuration: 1 / 3,
                            soundingEndBeat: 16,
                            showsNoteStart: true,
                        },
                    ],
                ]),
            };
            view.rerender(
                <Harness args={{ ...args, notes: [feedback], takeProjections: new Map([['clip-1', withStamp]]) }} />
            );
            fireEvent.mouseDown(canvas, { clientX: 55, clientY: yForPitch(70), detail: 2 });
            fireEvent.mouseUp(canvas, { clientX: 55, clientY: yForPitch(70), detail: 2 });
            vi.mocked(executeUserAppAction).mockClear();
            fireEvent.doubleClick(canvas, { clientX: 55, clientY: yForPitch(70), detail: 2 });

            expect(executeUserAppAction).not.toHaveBeenCalled();
            expect(mocks.removeMidiNote).not.toHaveBeenCalled();
        });

        it('context menu opens at the cursor with the beat under it', () => {
            const { canvas } = renderRoll();

            fireEvent.contextMenu(canvas, { clientX: 100, clientY: 200 });

            expect(latest.current?.ctxMenu).toEqual({ x: 100, y: 200, beat: 2.5 });
        });

        it('does not stamp a note when button 2 opens the context menu on empty pitch space', () => {
            const { canvas, args } = renderRoll({ selectedNoteIds: new Set(['n1']) });
            const point = { clientX: 100, clientY: yForPitch(70) };

            fireEvent.mouseDown(canvas, { ...point, button: 2 });
            fireEvent.contextMenu(canvas, { ...point, button: 2 });
            expect(latest.current?.ctxMenu).toEqual({ x: 100, y: point.clientY, beat: 2.5 });
            fireEvent.mouseUp(canvas, { ...point, button: 2 });

            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
            expect(setSelectedNoteIds).not.toHaveBeenCalled();
            expect(args.rubberBandRef.current).toBeNull();
            expect(args.dragPreviewRef.current).toBeNull();
            expect(mocks.playAuditionNote).not.toHaveBeenCalled();
        });

        it.each([
            { label: 'body', clientX: 100 },
            { label: 'left edge', clientX: 85 },
            { label: 'right edge', clientX: 155 },
            { label: 'body with Alt (duplicate)', clientX: 100, altKey: true },
        ])(
            'selects the note on a button 2 press over its $label without a drag preview or edit',
            ({ clientX, altKey }) => {
                const { canvas, args } = renderRoll();
                fireEvent.mouseDown(canvas, { clientX, clientY: yForPitch(60), button: 2, altKey });

                expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set(['n1']));

                fireEvent.mouseMove(canvas, { clientX: clientX + 40, clientY: yForPitch(60), buttons: 2 });
                expect(args.dragPreviewRef.current).toBeNull();
                expect(draw).not.toHaveBeenCalled();

                fireEvent.mouseUp(canvas, { clientX: clientX + 40, clientY: yForPitch(60), button: 2 });
                expect(args.dragPreviewRef.current).toBeNull();
                expect(draw).not.toHaveBeenCalled();
                expect(mocks.moveMidiNote).not.toHaveBeenCalled();
                expect(mocks.resizeMidiNote).not.toHaveBeenCalled();
                expect(mocks.batchAddMidiNotes).not.toHaveBeenCalled();
                expect(mocks.addMidiNote).not.toHaveBeenCalled();
                expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
                expect(mocks.playAuditionNote).not.toHaveBeenCalled();
            }
        );

        it('keeps shift-click selection toggling on a button 2 press over a note', () => {
            const { canvas } = renderRoll({ selectedNoteIds: new Set(['n1']) });

            fireEvent.mouseDown(canvas, {
                clientX: 100,
                clientY: yForPitch(60),
                button: 2,
                shiftKey: true,
            });

            const updater = setSelectedNoteIds.mock.calls[0]?.[0];
            expect(typeof updater).toBe('function');
            expect(updater(new Set(['n1']))).toEqual(new Set());
            expect(updater(new Set())).toEqual(new Set(['n1']));
            expect(mocks.playAuditionNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it('does not stamp a note when Ctrl+left-click opens the context menu on empty pitch space', () => {
            stubPlatform('MacIntel');
            const { canvas, args } = renderRoll({ selectedNoteIds: new Set(['n1']) });
            const point = { clientX: 100, clientY: yForPitch(70) };

            fireEvent.mouseDown(canvas, { ...point, button: 0, ctrlKey: true });
            fireEvent.contextMenu(canvas, { ...point, button: 0, ctrlKey: true });
            expect(latest.current?.ctxMenu).toEqual({ x: 100, y: point.clientY, beat: 2.5 });
            fireEvent.mouseUp(canvas, { ...point, button: 0, ctrlKey: true });

            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
            expect(setSelectedNoteIds).not.toHaveBeenCalled();
            expect(args.rubberBandRef.current).toBeNull();
            expect(args.dragPreviewRef.current).toBeNull();
            expect(mocks.playAuditionNote).not.toHaveBeenCalled();
        });

        it.each([
            { label: 'paint mode', overrides: { paintMode: true, notes: [] } },
            { label: 'step input', overrides: { stepInput: true, notes: [] } },
        ])('does not start a $label note on a Ctrl+left mousedown before any context menu', ({ overrides }) => {
            stubPlatform('MacIntel');
            const { canvas } = renderRoll(overrides);
            const point = { clientX: 100, clientY: yForPitch(70) };

            fireEvent.mouseDown(canvas, { ...point, button: 0, ctrlKey: true });

            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
            expect(setSelectedNoteIds).not.toHaveBeenCalled();
            expect(setStepBeat).not.toHaveBeenCalled();
            expect(mocks.playAuditionNote).not.toHaveBeenCalled();
        });

        it('keeps Ctrl+left-click as a primary stamp on non-Mac platforms', () => {
            stubPlatform('Win32');
            const { canvas } = renderRoll({ notes: [] });
            const point = { clientX: 100, clientY: yForPitch(70) };

            fireEvent.mouseDown(canvas, { ...point, button: 0, ctrlKey: true });
            fireEvent.mouseUp(canvas, { ...point, button: 0, ctrlKey: true });

            expect(mocks.addMidiNote).toHaveBeenCalledWith('clip-1', 70, 2, 1, PREFERRED_DEFAULT_VELOCITY);
            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                'Draw MIDI note',
                expect.any(Function),
                expect.any(Function)
            );
        });

        it('cancels a pending blank-space stamp when the context menu opens during the primary click', () => {
            const { canvas, args } = renderRoll({ selectedNoteIds: new Set(['n1']) });
            const point = { clientX: 100, clientY: yForPitch(70) };

            fireEvent.mouseDown(canvas, { ...point, button: 0 });
            expect(args.rubberBandRef.current).not.toBeNull();

            fireEvent.mouseDown(canvas, { ...point, button: 2 });
            fireEvent.contextMenu(canvas, { ...point, button: 2 });
            expect(latest.current?.ctxMenu).toEqual({ x: 100, y: point.clientY, beat: 2.5 });
            expect(args.rubberBandRef.current).toBeNull();
            expect(args.dragPreviewRef.current).toBeNull();
            expect(args.drawPreviewRef.current).toBeNull();
            expect(args.lassoPathRef.current).toBeNull();
            expect(mocks.auditionStop).toHaveBeenCalledTimes(1);

            fireEvent.mouseUp(canvas, { ...point, button: 2 });
            fireEvent.mouseUp(canvas, { ...point, button: 0 });

            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
            expect(setSelectedNoteIds).not.toHaveBeenCalled();
        });

        it('cancels an in-progress note drag when the context menu opens', () => {
            const { canvas, args } = renderRoll();
            const start = { clientX: 100, clientY: yForPitch(60) };
            const moved = { clientX: 140, clientY: yForPitch(60) };

            fireEvent.mouseDown(canvas, { ...start, button: 0 });
            fireEvent.mouseMove(canvas, { ...moved, buttons: 1 });
            expect(args.dragPreviewRef.current).not.toBeNull();

            fireEvent.mouseDown(canvas, { ...moved, button: 2 });
            fireEvent.contextMenu(canvas, { ...moved, button: 2 });
            expect(latest.current?.ctxMenu).toEqual({ x: 140, y: moved.clientY, beat: 3.5 });

            fireEvent.mouseUp(canvas, { ...moved, button: 2 });
            fireEvent.mouseUp(canvas, { ...moved, button: 0 });

            expect(args.dragPreviewRef.current).toBeNull();
            expect(mocks.moveMidiNote).not.toHaveBeenCalled();
            expect(mocks.resizeMidiNote).not.toHaveBeenCalled();
            expect(mocks.batchAddMidiNotes).not.toHaveBeenCalled();
            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it('cancels a pending blank-space stamp when contextmenu follows the button 2 mouseup', () => {
            const { canvas, args } = renderRoll({ selectedNoteIds: new Set(['n1']) });
            const point = { clientX: 100, clientY: yForPitch(70) };

            fireEvent.mouseDown(canvas, { ...point, button: 0 });
            expect(args.rubberBandRef.current).not.toBeNull();
            fireEvent.mouseDown(canvas, { ...point, button: 2 });
            fireEvent.mouseUp(canvas, { ...point, button: 2 });
            fireEvent.contextMenu(canvas, { ...point, button: 2 });
            fireEvent.mouseUp(canvas, { ...point, button: 0 });

            expect(latest.current?.ctxMenu).toEqual({ x: 100, y: point.clientY, beat: 2.5 });
            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
            expect(setSelectedNoteIds).not.toHaveBeenCalled();
            expect(args.rubberBandRef.current).toBeNull();
            expect(args.dragPreviewRef.current).toBeNull();
            expect(args.drawPreviewRef.current).toBeNull();
            expect(args.lassoPathRef.current).toBeNull();
        });

        it('cancels an in-progress note drag when contextmenu follows the button 2 mouseup', () => {
            const { canvas, args } = renderRoll();
            const start = { clientX: 100, clientY: yForPitch(60) };
            const moved = { clientX: 140, clientY: yForPitch(60) };

            fireEvent.mouseDown(canvas, { ...start, button: 0 });
            fireEvent.mouseMove(canvas, { ...moved, buttons: 1 });
            expect(args.dragPreviewRef.current).not.toBeNull();
            fireEvent.mouseDown(canvas, { ...moved, button: 2 });
            fireEvent.mouseUp(canvas, { ...moved, button: 2 });
            fireEvent.contextMenu(canvas, { ...moved, button: 2 });
            fireEvent.mouseUp(canvas, { ...moved, button: 0 });

            expect(latest.current?.ctxMenu).toEqual({ x: 140, y: moved.clientY, beat: 3.5 });
            expect(args.dragPreviewRef.current).toBeNull();
            expect(mocks.moveMidiNote).not.toHaveBeenCalled();
            expect(mocks.resizeMidiNote).not.toHaveBeenCalled();
            expect(mocks.batchAddMidiNotes).not.toHaveBeenCalled();
            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it('keeps the Paint undo entry when the context menu opens during a paint drag', () => {
            const { canvas } = renderRoll({ notes: [], paintMode: true });
            const point = { clientX: 100, clientY: yForPitch(70) };

            fireEvent.mouseDown(canvas, { ...point, button: 0 });
            expect(mocks.addMidiNote).toHaveBeenCalledTimes(1);

            fireEvent.contextMenu(canvas, { ...point, button: 2 });
            expect(latest.current?.ctxMenu).toEqual({ x: 100, y: point.clientY, beat: 2.5 });
            fireEvent.mouseUp(canvas, { ...point, button: 0 });

            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                'Paint 1 note',
                expect.any(Function),
                expect.any(Function)
            );
        });

        it('keeps the Paint undo entry when a button 2 mouseup ends a paint drag', () => {
            const { canvas } = renderRoll({ notes: [], paintMode: true });
            const point = { clientX: 100, clientY: yForPitch(70) };

            fireEvent.mouseDown(canvas, { ...point, button: 0 });
            fireEvent.mouseDown(canvas, { ...point, button: 2 });
            fireEvent.mouseUp(canvas, { ...point, button: 2 });

            expect(mocks.addMidiNote).toHaveBeenCalledTimes(1);
            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                'Paint 1 note',
                expect.any(Function),
                expect.any(Function)
            );
        });

        it('abandons a pending blank-space stamp when button 2 is pressed before the primary release', () => {
            const { canvas, args } = renderRoll({ selectedNoteIds: new Set(['n1']) });
            const point = { clientX: 100, clientY: yForPitch(70) };

            fireEvent.mouseDown(canvas, { ...point, button: 0 });
            expect(args.rubberBandRef.current).not.toBeNull();
            fireEvent.mouseDown(canvas, { ...point, button: 2 });
            expect(args.rubberBandRef.current).toBeNull();
            expect(args.dragPreviewRef.current).toBeNull();
            fireEvent.mouseUp(canvas, { ...point, button: 0 });
            fireEvent.mouseUp(canvas, { ...point, button: 2 });
            fireEvent.contextMenu(canvas, { ...point, button: 2 });

            expect(latest.current?.ctxMenu).toEqual({ x: 100, y: point.clientY, beat: 2.5 });
            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.moveMidiNote).not.toHaveBeenCalled();
            expect(mocks.resizeMidiNote).not.toHaveBeenCalled();
            expect(mocks.batchAddMidiNotes).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
            expect(setSelectedNoteIds).not.toHaveBeenCalled();
            expect(args.rubberBandRef.current).toBeNull();
            expect(args.dragPreviewRef.current).toBeNull();
            expect(args.drawPreviewRef.current).toBeNull();
            expect(args.lassoPathRef.current).toBeNull();
        });

        it.each([
            { label: 'move drag', startX: 100, endX: 140, altKey: false, resize: null },
            {
                label: 'left-edge resize',
                startX: 85,
                endX: 105,
                altKey: false,
                resize: { before: makeNote('n1', 60, 2, 2), after: makeNote('n1', 60, 3, 1) },
            },
            {
                label: 'right-edge resize',
                startX: 155,
                endX: 125,
                altKey: false,
                resize: { before: makeNote('n1', 60, 2, 2), after: makeNote('n1', 60, 2, 1) },
            },
            { label: 'duplicate drag', startX: 100, endX: 140, altKey: true, resize: null },
        ])(
            'abandons an armed $label when button 2 is pressed before the primary release',
            ({ startX, endX, altKey, resize }) => {
                if (resize) {
                    mocks.getNotesForClip.mockReturnValueOnce([resize.before]).mockReturnValueOnce([resize.after]);
                }
                const { canvas, args } = renderRoll();
                const start = { clientX: startX, clientY: yForPitch(60) };
                const end = { clientX: endX, clientY: yForPitch(60) };

                fireEvent.mouseDown(canvas, { ...start, button: 0, altKey });
                fireEvent.mouseMove(canvas, { ...end, buttons: 1, altKey });
                expect(args.dragPreviewRef.current).not.toBeNull();
                fireEvent.mouseDown(canvas, { ...end, button: 2, altKey });
                expect(args.dragPreviewRef.current).toBeNull();
                fireEvent.mouseUp(canvas, { ...end, button: 0, altKey });
                fireEvent.mouseUp(canvas, { ...end, button: 2, altKey });
                fireEvent.contextMenu(canvas, { ...end, button: 2, altKey });

                expect(latest.current?.ctxMenu).toEqual({
                    x: endX,
                    y: end.clientY,
                    beat: endX / BEAT_W,
                });
                expect(mocks.addMidiNote).not.toHaveBeenCalled();
                expect(mocks.moveMidiNote).not.toHaveBeenCalled();
                expect(mocks.resizeMidiNote).not.toHaveBeenCalled();
                expect(mocks.batchAddMidiNotes).not.toHaveBeenCalled();
                expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
                expect(args.dragPreviewRef.current).toBeNull();
                expect(args.rubberBandRef.current).toBeNull();
                expect(args.drawPreviewRef.current).toBeNull();
                expect(args.lassoPathRef.current).toBeNull();
                expect(setSelectedNoteIds).toHaveBeenLastCalledWith(new Set(['n1']));
            }
        );

        it('cancels a pending blank-space stamp when contextmenu opens without a secondary mousedown', () => {
            const { canvas, args } = renderRoll({ selectedNoteIds: new Set(['n1']) });
            const point = { clientX: 100, clientY: yForPitch(70) };

            fireEvent.mouseDown(canvas, { ...point, button: 0 });
            expect(args.rubberBandRef.current).not.toBeNull();
            fireEvent.contextMenu(canvas, { ...point, button: 0 });
            expect(latest.current?.ctxMenu).toEqual({ x: 100, y: point.clientY, beat: 2.5 });
            expect(args.rubberBandRef.current).toBeNull();
            expect(args.dragPreviewRef.current).toBeNull();
            expect(args.drawPreviewRef.current).toBeNull();
            expect(args.lassoPathRef.current).toBeNull();
            expect(mocks.auditionStop).toHaveBeenCalledTimes(1);
            fireEvent.mouseUp(canvas, { ...point, button: 0 });

            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
            expect(setSelectedNoteIds).not.toHaveBeenCalled();
        });

        it('cancels an armed note preview when contextmenu opens without a secondary mousedown', () => {
            const { canvas, args } = renderRoll();
            const start = { clientX: 100, clientY: yForPitch(60) };
            const moved = { clientX: 140, clientY: yForPitch(60) };

            fireEvent.mouseDown(canvas, { ...start, button: 0 });
            fireEvent.mouseMove(canvas, { ...moved, buttons: 1 });
            expect(args.dragPreviewRef.current).not.toBeNull();
            fireEvent.contextMenu(canvas, { ...moved, button: 0 });
            expect(latest.current?.ctxMenu).toEqual({ x: 140, y: moved.clientY, beat: 3.5 });
            expect(args.dragPreviewRef.current).toBeNull();
            fireEvent.mouseUp(canvas, { ...moved, button: 0 });

            expect(mocks.moveMidiNote).not.toHaveBeenCalled();
            expect(mocks.resizeMidiNote).not.toHaveBeenCalled();
            expect(mocks.batchAddMidiNotes).not.toHaveBeenCalled();
            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
            expect(args.dragPreviewRef.current).toBeNull();
            expect(args.rubberBandRef.current).toBeNull();
        });

        it('ignores a button 2 mouseup before the primary release after a primary press arms blank space', () => {
            const { canvas, args } = renderRoll({ selectedNoteIds: new Set(['n1']) });
            const point = { clientX: 100, clientY: yForPitch(70) };

            fireEvent.mouseDown(canvas, { ...point, button: 2 });
            expect(args.rubberBandRef.current).toBeNull();
            fireEvent.mouseDown(canvas, { ...point, button: 0 });
            expect(args.rubberBandRef.current).not.toBeNull();
            fireEvent.mouseUp(canvas, { ...point, button: 2 });
            fireEvent.contextMenu(canvas, { ...point, button: 2 });
            fireEvent.mouseUp(canvas, { ...point, button: 0 });

            expect(latest.current?.ctxMenu).toEqual({ x: 100, y: point.clientY, beat: 2.5 });
            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
            expect(setSelectedNoteIds).not.toHaveBeenCalled();
            expect(args.rubberBandRef.current).toBeNull();
            expect(args.dragPreviewRef.current).toBeNull();
        });

        it('ignores a button 2 mouseup before the primary release after a note drag is armed', () => {
            const { canvas, args } = renderRoll();
            const start = { clientX: 100, clientY: yForPitch(60) };
            const moved = { clientX: 140, clientY: yForPitch(60) };

            fireEvent.mouseDown(canvas, { ...start, button: 2 });
            expect(args.dragPreviewRef.current).toBeNull();
            fireEvent.mouseDown(canvas, { ...start, button: 0 });
            fireEvent.mouseMove(canvas, { ...moved, buttons: 1 });
            expect(args.dragPreviewRef.current).not.toBeNull();
            fireEvent.mouseUp(canvas, { ...moved, button: 2 });
            fireEvent.contextMenu(canvas, { ...moved, button: 2 });
            fireEvent.mouseUp(canvas, { ...moved, button: 0 });

            expect(latest.current?.ctxMenu).toEqual({ x: 140, y: moved.clientY, beat: 3.5 });
            expect(args.dragPreviewRef.current).toBeNull();
            expect(args.rubberBandRef.current).toBeNull();
            expect(mocks.moveMidiNote).not.toHaveBeenCalled();
            expect(mocks.resizeMidiNote).not.toHaveBeenCalled();
            expect(mocks.batchAddMidiNotes).not.toHaveBeenCalled();
            expect(mocks.addMidiNote).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });
    });

    describe('cross-clip hit-test z-order', () => {
        // The renderer paints secondary opened clips in openedClipIds order
        // (later clip on top) and the primary clip's notes last of all, so the
        // primary is always topmost. Hit-testing must resolve overlap the same
        // way: the topmost visibly painted note wins the click.
        const overlappingSecondaries = {
            openedClipNotes: {
                'clip-2': [makeNote('under', 55, 2, 2)],
                'clip-3': [makeNote('over', 55, 2, 2)],
            },
        };

        it('a primary-clip note painted over a secondary note receives the click', () => {
            const { canvas } = renderRoll({
                openedClipNotes: { 'clip-2': [makeNote('n2', 60, 2, 2)] },
            });

            fireEvent.mouseDown(canvas, { clientX: 100, clientY: yForPitch(60) });

            expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set(['n1']));
        });

        it('the topmost-painted secondary note receives the click, not the hidden one', () => {
            const { canvas } = renderRoll(overlappingSecondaries);

            fireEvent.mouseDown(canvas, { clientX: 100, clientY: yForPitch(55) });

            expect(setSelectedNoteIds).toHaveBeenCalledWith(new Set(['over']));
        });

        it('double-click deletes the topmost-painted secondary note from its owner clip', () => {
            const { canvas } = renderRoll(overlappingSecondaries);

            fireEvent.doubleClick(canvas, { clientX: 100, clientY: yForPitch(55) });

            expect(mocks.removeMidiNote).toHaveBeenCalledWith('clip-3', 'over');
            expect(mocks.removeMidiNote).not.toHaveBeenCalledWith('clip-2', 'under');
        });
    });

    describe('song-grid snapping with gridOriginBeat (#11425)', () => {
        it('snaps absolute beats to the song grid in cellStartAtPointer and snapToGrid', () => {
            expect(cellStartAtPointer(0.25, 0.65, 5.37)).toBeCloseTo(0.63, 10);
            expect(snapToGrid(0.25, 0.65, 5.37)).toBeCloseTo(0.63, 10);
        });

        it('stamps a note onto the song grid beat when gridOriginBeat is 5.37', () => {
            const { canvas } = renderRoll({
                notes: [],
                gridSnap: 0.25,
                gridOriginBeat: 5.37,
            });

            // 0.65 * 40 = 26px (0.02 beats past song beat 6 -> clipBeat 0.63).
            fireEvent.mouseDown(canvas, { clientX: 26, clientY: yForPitch(70) });
            fireEvent.mouseUp(canvas, { clientX: 26, clientY: yForPitch(70) });

            expect(mocks.addMidiNote).toHaveBeenCalledWith(
                'clip-1',
                70,
                expect.closeTo(0.63, 10),
                0.25,
                PREFERRED_DEFAULT_VELOCITY
            );
        });

        it('snaps painted notes onto the song grid in paint mode when gridOriginBeat is 5.37', () => {
            const { canvas } = renderRoll({
                paintMode: true,
                notes: [],
                gridSnap: 0.25,
                gridOriginBeat: 5.37,
            });

            fireEvent.mouseDown(canvas, { clientX: 26, clientY: yForPitch(70) });
            fireEvent.mouseMove(canvas, { clientX: 46, clientY: yForPitch(70) });
            fireEvent.mouseUp(canvas, { clientX: 46, clientY: yForPitch(70) });

            const paintedBeats = mocks.addMidiNote.mock.calls.map((call) => call[2] as number);
            const expectedBeats = [0.63, 0.88, 1.13];
            expect(paintedBeats[0]).toBeCloseTo(0.63, 10);
            expect(
                paintedBeats.every((beat) => expectedBeats.some((expected) => Math.abs(beat - expected) < 1e-9))
            ).toBe(true);
            expect(paintedBeats.some((beat) => Math.abs(beat - 0.63) < 1e-9)).toBe(true);
            expect(paintedBeats.some((beat) => Math.abs(beat - 0.88) < 1e-9)).toBe(true);
            expect(paintedBeats.some((beat) => Math.abs(beat - 1.13) < 1e-9)).toBe(true);
        });

        it('snaps draw preview end beat onto the song grid when gridOriginBeat is 5.37', () => {
            const args = buildArgs({
                notes: [],
                gridSnap: 0.25,
                gridOriginBeat: 5.37,
            });
            const fullArgs: HookArgs = { ...args, canvasRef: { current: null } };
            const ctx = createInteractionContext({
                args: fullArgs,
                refs: {
                    dragRef: {
                        current: createDragState({
                            mode: 'draw',
                            noteId: null,
                            startX: 25.2,
                            startY: 0,
                            origBeat: 0.63,
                            origPitch: 70,
                            origDuration: 0.25,
                        }),
                    },
                    paintNotesRef: { current: new Set() },
                    auditionRef: { current: null },
                    hoverTimerRef: { current: null },
                    hoverIntentRef: { current: null },
                    hoverNoteIdRef: { current: null },
                    previewStopTimerRef: { current: null },
                    previewStopRef: { current: null },
                    pendingStampRef: { current: null },
                    stampedByClickRef: { current: null },
                    cancelLasso: () => false,
                },
                targets: resolveInteractionTargets(fullArgs),
                ui: {
                    ctxMenu: null,
                    setCtxMenu: vi.fn(),
                    hoverCursor: 'crosshair',
                    setHoverCursor: vi.fn(),
                },
            });

            // 46px / 40 = 1.15 clip beats -> 6.52 song beats -> snaps to 6.50 song beats (1.13 clip beats).
            handleDrawPointerMove(ctx, ctx.refs.dragRef.current, 46);

            expect(fullArgs.drawPreviewRef.current?.beat).toBe(0.63);
            expect(fullArgs.drawPreviewRef.current?.duration).toBeCloseTo(0.5, 10);
        });
    });
});
