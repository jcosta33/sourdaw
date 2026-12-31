import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { pushUndoEntry } from '#/modules/Command/useCases';

import { NotePropertyLane } from '../NotePropertyLane';

const laneMocks = vi.hoisted(() => {
    const notesByClipId: Record<
        string,
        Array<{
            id: string;
            pitch: number;
            startBeat: number;
            duration: number;
            velocity: number;
            expression?: { pressure?: { offsetBeats: number; value: number }[] };
        }>
    > = {};
    return {
        midiState: { notesByClipId },
    };
});

vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    midiStore: {
        get value() {
            return laneMocks.midiState;
        },
    },
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: { value: { tracks: [] } },
}));

vi.mock('#/modules/Command/useCases', () => ({
    resetActionReplayAuthority: () => {
        throw new Error('Unexpected replay-authority reset in this lane fixture');
    },
    executeAppAction: vi.fn(),
    getExecutableAppActionEffect: vi.fn(),
    executeUserAppAction: vi.fn(),
    pushUndoEntry: vi.fn(),
}));

vi.mock('#/utils/UI/resolveToken', () => ({
    resolveToken: vi.fn(() => '#151515'),
}));

vi.mock('../../../helpers/oklchColor', () => ({
    colorWithAlpha: vi.fn((color: string, _alpha: number) => color),
    brightenColor: vi.fn((color: string) => color),
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(<TData,>(store: { value: TData | null }, fallback?: TData) => store.value ?? fallback),
}));

/**
 * Stand-in for the horizontally scrolling wrapper the lane is laid out inside.
 * Only `clientWidth` and `scrollLeft` are read, and they are exactly what
 * decides how wide the backing store is and which slice of the clip it covers.
 */
const scrollContainer = (scrollLeft = 0, clientWidth = 200): { current: HTMLElement } => {
    const element = document.createElement('div');
    Object.defineProperty(element, 'clientWidth', { value: clientWidth, configurable: true });
    Object.defineProperty(element, 'scrollLeft', { value: scrollLeft, writable: true, configurable: true });
    return { current: element };
};

type LaneNote = {
    id: string;
    pitch: number;
    startBeat: number;
    duration: number;
    velocity: number;
    expression?: { pressure?: { offsetBeats: number; value: number }[] };
};

// Shared jsdom 2d-context stub — the same object serves every canvas.
const ctx2d = document.createElement('canvas').getContext('2d')!;

const makeNote = (id: string, startBeat: number, velocity = 100): LaneNote => ({
    id,
    pitch: 60,
    startBeat,
    duration: 1,
    velocity,
});

const seedNotes = (notes: LaneNote[]): void => {
    laneMocks.midiState = { notesByClipId: { 'clip-1': notes } };
};

// setValue that behaves like the real use case: mutates the store state
// so the release handler can diff old vs new values.
const liveSetValue = vi.fn((clipId: string, noteId: string, value: number): void => {
    const note = (laneMocks.midiState.notesByClipId[clipId] ?? []).find((entry) => entry.id === noteId);
    if (note) {
        note.velocity = value;
    }
});

// The velocity setters as the app's behave: one note at a time rounds, a batch keeps the number.
const roundingSetValue = vi.fn((clipId: string, noteId: string, value: number): void => {
    liveSetValue(clipId, noteId, Math.round(Math.max(1, Math.min(127, value))));
});

const liveSetValues = vi.fn((clipId: string, updates: { noteId: string; velocity: number }[]): void => {
    for (const { noteId, velocity } of updates) {
        liveSetValue(clipId, noteId, velocity);
    }
});

const getCanvas = (): HTMLCanvasElement => {
    const canvas = screen.getByRole('group').querySelector('canvas');
    expect(canvas).not.toBeNull();
    return canvas!;
};

describe('NotePropertyLane', () => {
    const defaultProps = {
        clipId: 'clip-1',
        trackId: 'track-1',
        selectedNoteIds: new Set<string>(),
        beatWidth: 40,
        scrollRef: scrollContainer(),
        getValue: (note: { velocity: number }) => note.velocity,
        setValue: vi.fn(),
        label: 'Velocity',
        undoLabel: 'Change velocity',
    };

    beforeEach(() => {
        vi.clearAllMocks();
        laneMocks.midiState = { notesByClipId: {} };
    });

    it('should render without crashing', () => {
        render(<NotePropertyLane {...defaultProps} />);
        expect(screen.getByRole('group')).toBeInTheDocument();
    });

    it('should render with correct aria-label', () => {
        render(<NotePropertyLane {...defaultProps} />);
        expect(screen.getByLabelText('Velocity lane')).toBeInTheDocument();
    });

    it('should render canvas element', () => {
        render(<NotePropertyLane {...defaultProps} />);
        expect(screen.getByRole('group').querySelector('canvas')).toBeInTheDocument();
    });

    it('should render with correct label', () => {
        render(<NotePropertyLane {...defaultProps} label="Test Label" />);
        expect(screen.getByLabelText('Test Label lane')).toBeInTheDocument();
    });

    describe('value painting and ramps', () => {
        let rectSpy: { mockRestore: () => void };

        beforeEach(() => {
            // Deterministic geometry: 17px free on top of a 127px scale, so value = 144 - clientY, clamped.
            rectSpy = vi
                .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
                .mockReturnValue(new DOMRect(0, 0, 200, 144));
        });

        afterEach(() => {
            rectSpy.mockRestore();
        });

        it('draws one bar per note with height proportional to its value', () => {
            const fillRect = vi.spyOn(ctx2d, 'fillRect');
            seedNotes([makeNote('n1', 0, 127)]);

            render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);

            // The body over the painted span of the note, and its 2px top edge.
            expect(fillRect).toHaveBeenCalledWith(0.5, 17, 39, 127);
            expect(fillRect).toHaveBeenCalledWith(0.5, 17, 39, 2);
        });

        it('draws a recorded curve as a step line with one step per point across the note span', () => {
            const moveTo = vi.spyOn(ctx2d, 'moveTo');
            const lineTo = vi.spyOn(ctx2d, 'lineTo');
            moveTo.mockClear();
            lineTo.mockClear();
            seedNotes([
                {
                    ...makeNote('n1', 0, 10),
                    duration: 4,
                    expression: {
                        pressure: [
                            { offsetBeats: 1, value: 90 },
                            { offsetBeats: 3, value: 20 },
                        ],
                    },
                },
            ]);

            render(
                <NotePropertyLane
                    {...defaultProps}
                    setValue={liveSetValue}
                    getCurve={(note: LaneNote) => note.expression?.pressure}
                />
            );

            expect(moveTo).toHaveBeenCalledWith(0, expect.closeTo(134, 5));
            expect(lineTo.mock.calls).toEqual([
                [40, expect.closeTo(134, 5)],
                [40, expect.closeTo(54, 5)],
                [120, expect.closeTo(54, 5)],
                [120, expect.closeTo(124, 5)],
                [160, expect.closeTo(124, 5)],
            ]);
        });

        it('draws no curve line for a note without recorded changes', () => {
            const lineTo = vi.spyOn(ctx2d, 'lineTo');
            lineTo.mockClear();
            seedNotes([makeNote('n1', 0, 10)]);

            render(
                <NotePropertyLane
                    {...defaultProps}
                    setValue={liveSetValue}
                    getCurve={(note: LaneNote) => note.expression?.pressure}
                />
            );

            expect(lineTo).not.toHaveBeenCalled();
        });

        it('renders an empty-state hint when the clip has no notes', () => {
            const fillText = vi.spyOn(ctx2d, 'fillText');

            render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);

            expect(fillText).toHaveBeenCalledWith(
                'No notes — add MIDI to edit velocity',
                expect.any(Number),
                expect.any(Number)
            );
        });

        it('painting a note sets its value from the pointer height and records an undo diff', () => {
            seedNotes([makeNote('n1', 0, 100)]);
            render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);
            const canvas = getCanvas();

            fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 2 });
            expect(liveSetValue).toHaveBeenCalledWith('clip-1', 'n1', 127);

            fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 10, clientY: 2 });
            expect(pushUndoEntry).toHaveBeenCalledWith('Change velocity', expect.any(Function), expect.any(Function));

            const undoFn = vi.mocked(pushUndoEntry).mock.calls[0]?.[1];
            expect(undoFn).toBeDefined();
            undoFn!();
            expect(liveSetValue).toHaveBeenLastCalledWith('clip-1', 'n1', 100);
        });

        it('commits a selected frozen occurrence through its owner callback without a base write or second undo entry', () => {
            const sourceRow = makeNote('original', 5.5, 90);
            const viewNote = makeNote('view-first', 2, 90);
            const setFrozenValue = vi.fn();
            const projection = {
                notes: [viewNote],
                baseOccurrences: [],
                baseControllers: [],
                basePitchBends: [],
                frozenControllers: [],
                frozenPitchBends: [],
                baseNotes: [],
                baseOwnersByViewId: new Map(),
                ownersByViewId: new Map([
                    [
                        viewNote.id,
                        {
                            laneId: 'lane',
                            takeId: 'selected',
                            sourceClipId: 'source',
                            sourceEntryBeat: 5,
                            row: sourceRow,
                            occurrenceIndex: 0,
                            displayedStartBeat: 2,
                            displayedDuration: 1,
                            soundingEndBeat: 16,
                            showsNoteStart: true,
                        },
                    ],
                ]),
                coveredWindows: [{ startBeat: 0, endBeat: 4 }],
                insertOwnerAtBeat: () => null,
                takeRowRoomBeats: () => Infinity,
            };
            render(
                <NotePropertyLane
                    {...defaultProps}
                    primaryClipNotes={[viewNote]}
                    takeProjections={new Map([['clip-1', projection]])}
                    setFrozenValue={setFrozenValue}
                    setValue={liveSetValue}
                />
            );
            const canvas = getCanvas();
            fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 2 });
            fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 90, clientY: 2 });
            expect(setFrozenValue).toHaveBeenCalledWith(viewNote.id, 127);
            expect(liveSetValue).not.toHaveBeenCalled();
            expect(pushUndoEntry).not.toHaveBeenCalled();
        });

        it('edits a clipped base-gap view through its original base note and restores it with Undo', () => {
            const original = { ...makeNote('base-original', 0, 90), duration: 6 };
            const view = { ...original, id: 'base-gap-view', startBeat: 4, duration: 2 };
            seedNotes([original]);
            const projection = {
                notes: [],
                baseOccurrences: [],
                baseControllers: [],
                basePitchBends: [],
                frozenControllers: [],
                frozenPitchBends: [],
                baseNotes: [view],
                baseOwnersByViewId: new Map([
                    [
                        view.id,
                        {
                            row: original,
                            displayedStartBeat: 4,
                            displayedDuration: 2,
                            soundingEndBeat: 16,
                            showsNoteStart: true,
                        },
                    ],
                ]),
                ownersByViewId: new Map(),
                coveredWindows: [{ startBeat: 2, endBeat: 4 }],
                insertOwnerAtBeat: () => null,
                takeRowRoomBeats: () => Infinity,
            };
            render(
                <NotePropertyLane
                    {...defaultProps}
                    primaryClipNotes={[view]}
                    takeProjections={new Map([['clip-1', projection]])}
                    setValue={liveSetValue}
                />
            );
            const canvas = getCanvas();
            fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 170, clientY: 2 });
            fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 170, clientY: 2 });
            expect(liveSetValue).toHaveBeenCalledWith('clip-1', original.id, 127);
            expect(pushUndoEntry).toHaveBeenCalledTimes(1);
            const undoFn = vi.mocked(pushUndoEntry).mock.calls[0]?.[1];
            undoFn!();
            expect(liveSetValue).toHaveBeenLastCalledWith('clip-1', original.id, 90);
        });

        it('hit-tests the topmost (last-painted) note when notes overlap', () => {
            // n1 and n2 share the same startBeat and fully overlap on screen.
            // The paint loop draws array order, so n2 renders on top — the hit
            // test must prefer it, not the first (bottommost) array match.
            seedNotes([makeNote('n1', 0, 100), makeNote('n2', 0, 50)]);
            render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);
            const canvas = getCanvas();

            fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 2 });

            expect(liveSetValue).toHaveBeenCalledWith('clip-1', 'n2', 127);
            expect(liveSetValue).not.toHaveBeenCalledWith('clip-1', 'n1', expect.anything());
        });

        it('drag-through paints the note currently under the cursor', () => {
            seedNotes([makeNote('n1', 0, 100), makeNote('n2', 2, 100)]);
            render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);
            const canvas = getCanvas();

            fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 2 });
            // n2 spans x 81–119; clientY 129 → bottom → value 0
            fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 144 });

            expect(liveSetValue).toHaveBeenLastCalledWith('clip-1', 'n2', 0);

            fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 90, clientY: 144 });
            expect(pushUndoEntry).toHaveBeenCalledWith('Change velocity', expect.any(Function), expect.any(Function));
        });

        it.each([
            { selected: ['n1'], written: 'n1', expected: { n1: 63, n2: 100 } },
            { selected: [], written: 'n2', expected: { n1: 100, n2: 63 } },
        ])(
            'press and stroke on a chord with $selected selected write $written alone, undone in one step',
            async ({ selected, written, expected }) => {
                seedNotes([makeNote('n1', 0, 100), makeNote('n2', 0, 100)]);
                render(
                    <NotePropertyLane {...defaultProps} setValue={liveSetValue} selectedNoteIds={new Set(selected)} />
                );
                const canvas = getCanvas();
                const velocities = (): Record<string, number> =>
                    Object.fromEntries(
                        (laneMocks.midiState.notesByClipId['clip-1'] ?? []).map((note) => [note.id, note.velocity])
                    );

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 2 });
                expect(liveSetValue.mock.calls).toEqual([['clip-1', written, 127]]);
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 20, clientY: 81 });
                fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 20, clientY: 81 });
                expect(velocities()).toEqual(expected);

                expect(pushUndoEntry).toHaveBeenCalledTimes(1);
                await act(async () => {
                    await vi.mocked(pushUndoEntry).mock.lastCall?.[1]();
                });
                expect(velocities()).toEqual({ n1: 100, n2: 100 });
            }
        );

        it('shift+drag with a multi-selection applies a linear ramp across the selected notes', () => {
            seedNotes([makeNote('n1', 0, 100), makeNote('n2', 2, 100), makeNote('n3', 4, 100)]);
            render(
                <NotePropertyLane
                    {...defaultProps}
                    setValue={liveSetValue}
                    selectedNoteIds={new Set(['n1', 'n2', 'n3'])}
                />
            );
            const canvas = getCanvas();

            fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 2, shiftKey: true });

            expect(liveSetValue).toHaveBeenCalledWith('clip-1', 'n1', 100);
            expect(liveSetValue).toHaveBeenCalledWith('clip-1', 'n2', 114);
            expect(liveSetValue).toHaveBeenCalledWith('clip-1', 'n3', 127);

            fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 10, clientY: 2 });
            expect(pushUndoEntry).toHaveBeenCalledWith(
                'Change velocity ramp',
                expect.any(Function),
                expect.any(Function)
            );
        });

        it('shows ramp handles only for a multi-selection', () => {
            seedNotes([makeNote('n1', 0, 100), makeNote('n3', 4, 100)]);
            const single = render(
                <NotePropertyLane {...defaultProps} setValue={liveSetValue} selectedNoteIds={new Set(['n1'])} />
            );
            expect(single.container.querySelectorAll('div.cursor-ns-resize')).toHaveLength(0);
            single.unmount();

            const multi = render(
                <NotePropertyLane {...defaultProps} setValue={liveSetValue} selectedNoteIds={new Set(['n1', 'n3'])} />
            );
            expect(multi.container.querySelectorAll('div.cursor-ns-resize')).toHaveLength(2);
            expect(multi.container.querySelector('svg line')).not.toBeNull();
        });

        it('holds a ramp handle at value 0 inside the lane, where a press changes nothing', () => {
            seedNotes([makeNote('n1', 0, 0), makeNote('n3', 4, 100)]);
            const { container } = render(
                <NotePropertyLane {...defaultProps} setValue={liveSetValue} selectedNoteIds={new Set(['n1', 'n3'])} />
            );
            const handle = container.querySelectorAll<HTMLElement>('div.cursor-ns-resize')[0]!;
            expect(handle.style.top).toBe('calc(100% - 6px)');

            fireEvent.pointerDown(handle, { pointerId: 3, clientX: 23, clientY: 134 });
            fireEvent.pointerMove(handle, { pointerId: 3, clientX: 23, clientY: 134 });
            fireEvent.pointerUp(handle, { pointerId: 3, clientX: 23, clientY: 134 });

            expect(liveSetValue).not.toHaveBeenCalled();
            expect(pushUndoEntry).not.toHaveBeenCalled();
        });

        it.each([
            { drag: 'straight up', clientX: 23, clientY: 40, value: 94 },
            { drag: 'sideways', clientX: 63, clientY: 134, value: 0 },
        ])('moves a ramp handle pressed off its centre by the travel $drag', ({ clientX, clientY, value }) => {
            seedNotes([makeNote('n1', 0, 0), makeNote('n3', 4, 100)]);
            const { container } = render(
                <NotePropertyLane {...defaultProps} setValue={liveSetValue} selectedNoteIds={new Set(['n1', 'n3'])} />
            );
            const handle = container.querySelectorAll<HTMLElement>('div.cursor-ns-resize')[0]!;

            fireEvent.pointerDown(handle, { pointerId: 3, clientX: 23, clientY: 134 });
            fireEvent.pointerMove(handle, { pointerId: 3, clientX, clientY });

            expect(laneMocks.midiState.notesByClipId['clip-1']?.map((note) => note.velocity)).toEqual([value, 100]);
        });

        it('does not jump an interior ramp handle pressed off its centre', () => {
            seedNotes([makeNote('n1', 0, 20), makeNote('n3', 4, 100)]);
            const { container } = render(
                <NotePropertyLane {...defaultProps} setValue={liveSetValue} selectedNoteIds={new Set(['n1', 'n3'])} />
            );
            const handle = container.querySelectorAll<HTMLElement>('div.cursor-ns-resize')[1]!;

            fireEvent.pointerDown(handle, { pointerId: 3, clientX: 180, clientY: 47 });
            fireEvent.pointerMove(handle, { pointerId: 3, clientX: 180, clientY: 37 });

            expect(laneMocks.midiState.notesByClipId['clip-1']?.map((note) => note.velocity)).toEqual([20, 110]);
        });

        it('keeps a note off the ramp line, stored finer than shown, when the handle is moved sideways', () => {
            seedNotes([makeNote('n1', 0, 100), makeNote('n2', 2, 30.5), makeNote('n3', 4, 100)]);
            const { container } = render(
                <NotePropertyLane
                    {...defaultProps}
                    setValue={liveSetValue}
                    selectedNoteIds={new Set(['n1', 'n2', 'n3'])}
                />
            );
            const handle = container.querySelectorAll<HTMLElement>('div.cursor-ns-resize')[0]!;

            fireEvent.pointerDown(handle, { pointerId: 3, clientX: 23, clientY: 47 });
            fireEvent.pointerMove(handle, { pointerId: 3, clientX: 63, clientY: 47 });
            fireEvent.pointerUp(handle, { pointerId: 3, clientX: 63, clientY: 47 });

            expect(liveSetValue).not.toHaveBeenCalled();
            expect(pushUndoEntry).not.toHaveBeenCalled();
        });

        it('restores every ramped note, with no undo entry, when a handle is dragged away and back', () => {
            seedNotes([makeNote('n1', 0, 100), makeNote('n2', 2, 30.5), makeNote('n3', 4, 100)]);
            const { container } = render(
                <NotePropertyLane
                    {...defaultProps}
                    setValue={roundingSetValue}
                    setValues={liveSetValues}
                    selectedNoteIds={new Set(['n1', 'n2', 'n3'])}
                />
            );
            const handle = container.querySelectorAll<HTMLElement>('div.cursor-ns-resize')[0]!;
            const velocities = () => laneMocks.midiState.notesByClipId['clip-1']?.map((note) => note.velocity);

            fireEvent.pointerDown(handle, { pointerId: 3, clientX: 23, clientY: 47 });
            fireEvent.pointerMove(handle, { pointerId: 3, clientX: 23, clientY: 87 });
            expect(velocities()).toEqual([60, 80, 100]);

            fireEvent.pointerMove(handle, { pointerId: 3, clientX: 23, clientY: 47 });
            fireEvent.pointerUp(handle, { pointerId: 3, clientX: 23, clientY: 47 });

            expect(velocities()).toEqual([100, 30.5, 100]);
            expect(pushUndoEntry).not.toHaveBeenCalled();
        });

        it('keeps an edit from elsewhere when a handle that has written no ramp is moved sideways', () => {
            seedNotes([makeNote('n1', 0, 100), makeNote('n2', 2, 30), makeNote('n3', 4, 100)]);
            const { container } = render(
                <NotePropertyLane
                    {...defaultProps}
                    setValue={roundingSetValue}
                    setValues={liveSetValues}
                    selectedNoteIds={new Set(['n1', 'n2', 'n3'])}
                />
            );
            const handle = container.querySelectorAll<HTMLElement>('div.cursor-ns-resize')[0]!;
            const velocities = () => laneMocks.midiState.notesByClipId['clip-1']?.map((note) => note.velocity);

            fireEvent.pointerDown(handle, { pointerId: 3, clientX: 23, clientY: 47 });
            liveSetValue('clip-1', 'n2', 45);
            fireEvent.pointerMove(handle, { pointerId: 3, clientX: 43, clientY: 47 });
            expect(velocities()).toEqual([100, 45, 100]);

            fireEvent.pointerMove(handle, { pointerId: 3, clientX: 43, clientY: 87 });
            fireEvent.pointerMove(handle, { pointerId: 3, clientX: 43, clientY: 47 });
            liveSetValue('clip-1', 'n2', 55);
            fireEvent.pointerMove(handle, { pointerId: 3, clientX: 63, clientY: 47 });

            expect(velocities()).toEqual([100, 55, 100]);
        });

        it('keeps the ramp on the value scale when the lane is resized', () => {
            const resizes: (() => void)[] = [];
            vi.stubGlobal(
                'ResizeObserver',
                class {
                    constructor(callback: ResizeObserverCallback) {
                        resizes.push(() => callback([], this));
                    }
                    observe = vi.fn();
                    unobserve = vi.fn();
                    disconnect = vi.fn();
                }
            );
            seedNotes([makeNote('n1', 0, 68), makeNote('n3', 4, 25)]);
            const { container } = render(
                <NotePropertyLane {...defaultProps} setValue={liveSetValue} selectedNoteIds={new Set(['n1', 'n3'])} />
            );
            const wrapper = container.querySelector('svg')?.parentElement;
            expect(wrapper?.style.top).toBe('17px');

            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 47));
            act(() => {
                for (const resize of resizes) {
                    resize();
                }
            });

            expect(wrapper?.style.top).toBe('6px');
            vi.unstubAllGlobals();
        });

        it('uses percentage y coordinates from the top of the value scale for the ramp guide and handles', () => {
            seedNotes([makeNote('n1', 0, 68), makeNote('n3', 4, 25)]);
            const { container, rerender } = render(
                <NotePropertyLane {...defaultProps} setValue={liveSetValue} selectedNoteIds={new Set(['n1', 'n3'])} />
            );

            const line = container.querySelector('svg line');
            const handles = container.querySelectorAll<HTMLDivElement>('div.cursor-ns-resize');
            expect(line).not.toBeNull();
            expect(handles).toHaveLength(2);

            const initialLeftPct = (1 - 68 / 127) * 100;
            const rightPct = (1 - 25 / 127) * 100;
            expect(line?.getAttribute('y1')).toBe(`${initialLeftPct}%`);
            expect(line?.getAttribute('y2')).toBe(`${rightPct}%`);
            expect(line?.getAttribute('y1')).not.toContain('calc(');
            expect(line?.getAttribute('y2')).not.toContain('calc(');

            expect(handles[0]?.style.top).toMatch(/%$/);
            expect(handles[1]?.style.top).toMatch(/%$/);
            expect(Number.parseFloat(handles[0]?.style.top ?? '')).toBeCloseTo(initialLeftPct, 3);
            expect(Number.parseFloat(handles[1]?.style.top ?? '')).toBeCloseTo(rightPct, 3);

            const svg = container.querySelector('svg');
            const wrapper = handles[0]?.parentElement;
            expect(svg).not.toBeNull();
            expect(svg?.parentElement).toBe(wrapper);
            expect(wrapper).toBe(handles[1]?.parentElement);
            expect(wrapper?.classList.contains('inset-x-0')).toBe(true);
            expect(wrapper?.style.top).toBe('17px');
            expect(wrapper?.classList.contains('bottom-0')).toBe(true);
            expect(wrapper?.classList.contains('pointer-events-none')).toBe(true);
            expect(svg?.classList.contains('h-full')).toBe(true);
            expect(svg?.classList.contains('w-full')).toBe(true);
            expect(svg?.classList.contains('overflow-visible')).toBe(true);
            expect(handles[0]?.classList.contains('pointer-events-auto')).toBe(true);
            expect(handles[1]?.classList.contains('pointer-events-auto')).toBe(true);

            seedNotes([makeNote('n1', 0, 30), makeNote('n3', 4, 25)]);
            rerender(
                <NotePropertyLane {...defaultProps} setValue={liveSetValue} selectedNoteIds={new Set(['n1', 'n3'])} />
            );

            const updatedLeftPct = (1 - 30 / 127) * 100;
            const updatedLine = container.querySelector('svg line');
            const updatedHandles = container.querySelectorAll<HTMLDivElement>('div.cursor-ns-resize');
            expect(updatedLine?.getAttribute('y1')).toBe(`${updatedLeftPct}%`);
            expect(updatedLine?.getAttribute('y1')).not.toContain('calc(');
            expect(updatedHandles[0]?.style.top).toMatch(/%$/);
            expect(Number.parseFloat(updatedHandles[0]?.style.top ?? '')).toBeCloseTo(updatedLeftPct, 3);
        });

        it('dragging the right ramp handle rewrites the ramp and undoes through setValues', () => {
            seedNotes([makeNote('n1', 0, 100), makeNote('n3', 4, 100)]);
            const setValues = vi.fn();
            const { container } = render(
                <NotePropertyLane
                    {...defaultProps}
                    setValue={liveSetValue}
                    setValues={setValues}
                    selectedNoteIds={new Set(['n1', 'n3'])}
                />
            );

            const handles = container.querySelectorAll('div.cursor-ns-resize');
            expect(handles).toHaveLength(2);

            fireEvent.pointerDown(handles[1]!, { pointerId: 3, clientY: 44 });
            fireEvent.pointerMove(handles[1]!, { pointerId: 3, clientY: 2 });

            expect(liveSetValue).toHaveBeenCalledWith('clip-1', 'n1', 100);
            expect(liveSetValue).toHaveBeenCalledWith('clip-1', 'n3', 127);

            fireEvent.pointerUp(handles[1]!, { pointerId: 3, clientY: 2 });
            expect(pushUndoEntry).toHaveBeenCalledWith(
                'Change velocity ramp',
                expect.any(Function),
                expect.any(Function)
            );

            const redoFn = vi.mocked(pushUndoEntry).mock.lastCall?.[2];
            expect(redoFn).toBeDefined();
            redoFn!();
            expect(setValues).toHaveBeenCalledWith('clip-1', [{ noteId: 'n3', velocity: 127 }]);
        });

        describe('Escape mid-drag', () => {
            const readVelocities = (): Record<string, number> =>
                Object.fromEntries(
                    (laneMocks.midiState.notesByClipId['clip-1'] ?? []).map((note) => [note.id, note.velocity])
                );

            const pressEscape = (): void => {
                fireEvent.keyDown(window, { key: 'Escape' });
            };

            it('reverts a paint drag, the press write included, and records no undo entry', () => {
                seedNotes([makeNote('n1', 0, 100), makeNote('n2', 2, 80)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 2 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 144 });
                expect(readVelocities()).toEqual({ n1: 127, n2: 0 });

                pressEscape();

                expect(readVelocities()).toEqual({ n1: 100, n2: 80 });
                expect(pushUndoEntry).not.toHaveBeenCalled();

                // The release the browser still delivers neither paints nor commits.
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 10, clientY: 81 });
                fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 10, clientY: 81 });
                expect(readVelocities()).toEqual({ n1: 100, n2: 80 });
                expect(pushUndoEntry).not.toHaveBeenCalled();
            });

            it('reverts the value a bare press wrote', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);

                fireEvent.pointerDown(getCanvas(), { pointerId: 1, clientX: 10, clientY: 2 });
                expect(readVelocities()).toEqual({ n1: 127 });

                pressEscape();

                expect(readVelocities()).toEqual({ n1: 100 });
                expect(pushUndoEntry).not.toHaveBeenCalled();
            });

            it('reverts a shift+drag ramp', () => {
                seedNotes([makeNote('n1', 0, 100), makeNote('n2', 2, 90), makeNote('n3', 4, 80)]);
                render(
                    <NotePropertyLane
                        {...defaultProps}
                        setValue={liveSetValue}
                        selectedNoteIds={new Set(['n1', 'n2', 'n3'])}
                    />
                );
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 2, shiftKey: true });
                expect(readVelocities()).toEqual({ n1: 100, n2: 114, n3: 127 });

                pressEscape();

                expect(readVelocities()).toEqual({ n1: 100, n2: 90, n3: 80 });
                expect(pushUndoEntry).not.toHaveBeenCalled();
            });

            it('reverts a ramp end-handle drag', () => {
                seedNotes([makeNote('n1', 0, 100), makeNote('n3', 4, 60)]);
                const { container } = render(
                    <NotePropertyLane
                        {...defaultProps}
                        setValue={liveSetValue}
                        setValues={liveSetValues}
                        selectedNoteIds={new Set(['n1', 'n3'])}
                    />
                );
                const handles = container.querySelectorAll('div.cursor-ns-resize');

                fireEvent.pointerDown(handles[1]!, { pointerId: 3, clientY: 84 });
                fireEvent.pointerMove(handles[1]!, { pointerId: 3, clientY: 2 });
                expect(readVelocities()).toEqual({ n1: 100, n3: 127 });

                pressEscape();

                expect(readVelocities()).toEqual({ n1: 100, n3: 60 });
                expect(pushUndoEntry).not.toHaveBeenCalled();
            });

            it('drops the values buffered for a frozen occurrence instead of committing them later', () => {
                const sourceRow = makeNote('original', 5.5, 90);
                const viewNote = makeNote('view-first', 2, 90);
                const plainNote = makeNote('plain', 0, 70);
                seedNotes([plainNote]);
                const setFrozenValue = vi.fn();
                const projection = {
                    notes: [viewNote],
                    baseOccurrences: [],
                    baseControllers: [],
                    basePitchBends: [],
                    frozenControllers: [],
                    frozenPitchBends: [],
                    baseNotes: [],
                    baseOwnersByViewId: new Map(),
                    ownersByViewId: new Map([
                        [
                            viewNote.id,
                            {
                                laneId: 'lane',
                                takeId: 'selected',
                                sourceClipId: 'source',
                                sourceEntryBeat: 5,
                                row: sourceRow,
                                occurrenceIndex: 0,
                                displayedStartBeat: 2,
                                displayedDuration: 1,
                                soundingEndBeat: 16,
                                showsNoteStart: true,
                            },
                        ],
                    ]),
                    coveredWindows: [{ startBeat: 0, endBeat: 4 }],
                    insertOwnerAtBeat: () => null,
                    takeRowRoomBeats: () => Infinity,
                };
                render(
                    <NotePropertyLane
                        {...defaultProps}
                        primaryClipNotes={[plainNote, viewNote]}
                        takeProjections={new Map([['clip-1', projection]])}
                        setFrozenValue={setFrozenValue}
                        setValue={liveSetValue}
                    />
                );
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 2 });
                pressEscape();
                expect(setFrozenValue).not.toHaveBeenCalled();

                // The next gesture, on another note, commits only its own value,
                // never the abandoned one.
                fireEvent.pointerDown(canvas, { pointerId: 2, clientX: 10, clientY: 81 });
                fireEvent.pointerUp(canvas, { pointerId: 2, clientX: 10, clientY: 81 });
                expect(liveSetValue).toHaveBeenLastCalledWith('clip-1', 'plain', 63);
                expect(setFrozenValue).not.toHaveBeenCalled();
            });
        });

        describe('cross-clip selection scope', () => {
            // A selection can span every clip the piano roll has open; the lane
            // must draw and edit the notes of every clip that selection
            // reaches, addressing each through its own clip — the same
            // ownership rule the digit-key velocity presets follow.

            /** Primary clip holds n1 (beat 0); opened clip-2 holds n2/n3. */
            const seedTwoClips = (): Record<string, LaneNote[]> => {
                const primary = [makeNote('n1', 0, 100)];
                const secondary = [makeNote('n2', 2, 80), makeNote('n3', 4, 60)];
                laneMocks.midiState = { notesByClipId: { 'clip-1': primary, 'clip-2': secondary } };
                return { 'clip-2': secondary };
            };

            it('renders bars for secondary-clip notes once the selection reaches into their clip', () => {
                const openedClipNotes = seedTwoClips();
                const fillRect = vi.spyOn(ctx2d, 'fillRect');

                render(
                    <NotePropertyLane
                        {...defaultProps}
                        setValue={liveSetValue}
                        openedClipNotes={openedClipNotes}
                        selectedNoteIds={new Set(['n1', 'n2', 'n3'])}
                    />
                );

                expect(fillRect).toHaveBeenCalledWith(80.5, expect.closeTo(64, 5), 39, expect.closeTo(80, 5));
                expect(fillRect).toHaveBeenCalledWith(160.5, expect.closeTo(84, 5), 39, expect.closeTo(60, 5));
            });

            it('a single-clip selection keeps the lane scoped to the primary clip', () => {
                const openedClipNotes = seedTwoClips();
                const fillRect = vi.spyOn(ctx2d, 'fillRect');

                render(
                    <NotePropertyLane
                        {...defaultProps}
                        setValue={liveSetValue}
                        openedClipNotes={openedClipNotes}
                        selectedNoteIds={new Set(['n1'])}
                    />
                );

                // Only n1's bar — the opened clip the selection does not touch
                // stays out of the picture and out of the hit test.
                const barTops = fillRect.mock.calls.filter(([, , , height]) => height === 2);
                expect(barTops.map(([left]) => left)).toEqual([0.5]);
                expect(fillRect).toHaveBeenCalledWith(0.5, expect.closeTo(44, 5), 39, expect.closeTo(100, 5));

                fireEvent.pointerDown(getCanvas(), { pointerId: 1, clientX: 90, clientY: 2 });
                expect(liveSetValue).not.toHaveBeenCalled();
            });

            it('keeps the empty-state hint when the primary clip has no notes, opened clips or not', () => {
                const secondary = [makeNote('n2', 2, 80)];
                laneMocks.midiState = { notesByClipId: { 'clip-1': [], 'clip-2': secondary } };
                const fillText = vi.spyOn(ctx2d, 'fillText');

                render(
                    <NotePropertyLane
                        {...defaultProps}
                        setValue={liveSetValue}
                        openedClipNotes={{ 'clip-2': secondary }}
                    />
                );

                expect(fillText).toHaveBeenCalledWith(
                    'No notes — add MIDI to edit velocity',
                    expect.any(Number),
                    expect.any(Number)
                );
            });

            it('hit-testing resolves a secondary-clip note through its own clip', () => {
                const openedClipNotes = seedTwoClips();

                render(
                    <NotePropertyLane
                        {...defaultProps}
                        setValue={liveSetValue}
                        openedClipNotes={openedClipNotes}
                        selectedNoteIds={new Set(['n1', 'n2', 'n3'])}
                    />
                );

                // n3's bar spans content x 161–199; the press paints it at 127
                // (clientY 2 is the top of the usable range) through clip-2.
                fireEvent.pointerDown(getCanvas(), { pointerId: 1, clientX: 170, clientY: 2 });

                expect(liveSetValue).toHaveBeenCalledWith('clip-2', 'n3', 127);
            });

            it('a shift+drag ramp across a cross-clip selection writes every note through its own clip', () => {
                const openedClipNotes = seedTwoClips();

                render(
                    <NotePropertyLane
                        {...defaultProps}
                        setValue={liveSetValue}
                        openedClipNotes={openedClipNotes}
                        selectedNoteIds={new Set(['n1', 'n2', 'n3'])}
                    />
                );

                fireEvent.pointerDown(getCanvas(), { pointerId: 1, clientX: 10, clientY: 2, shiftKey: true });

                expect(liveSetValue).toHaveBeenCalledWith('clip-1', 'n1', 100);
                expect(liveSetValue).toHaveBeenCalledWith('clip-2', 'n2', 114);
                expect(liveSetValue).toHaveBeenCalledWith('clip-2', 'n3', 127);

                fireEvent.pointerUp(getCanvas(), { pointerId: 1, clientX: 10, clientY: 2 });
                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Change velocity ramp',
                    expect.any(Function),
                    expect.any(Function)
                );

                // n1 held its anchor value, so the diff spans only what really
                // changed — and each row restores through its own clip.
                liveSetValue.mockClear();
                const undoFn = vi.mocked(pushUndoEntry).mock.lastCall?.[1];
                undoFn!();
                expect(liveSetValue).toHaveBeenCalledWith('clip-2', 'n2', 80);
                expect(liveSetValue).toHaveBeenCalledWith('clip-2', 'n3', 60);
                expect(liveSetValue).not.toHaveBeenCalledWith('clip-1', expect.anything(), expect.anything());
            });

            it('a ramp-handle drag commits one undo entry whose redo batches setValues per clip', () => {
                const openedClipNotes = seedTwoClips();
                const setValues = vi.fn();
                const { container } = render(
                    <NotePropertyLane
                        {...defaultProps}
                        setValue={liveSetValue}
                        setValues={setValues}
                        openedClipNotes={openedClipNotes}
                        selectedNoteIds={new Set(['n1', 'n2', 'n3'])}
                    />
                );

                const leftHandle = container.querySelectorAll('div.cursor-ns-resize')[0]!;
                fireEvent.pointerDown(leftHandle, { pointerId: 3, clientY: 44 });
                fireEvent.pointerMove(leftHandle, { pointerId: 3, clientY: 2 });

                expect(liveSetValue).toHaveBeenCalledWith('clip-1', 'n1', 127);
                expect(liveSetValue).toHaveBeenCalledWith('clip-2', 'n2', 94);

                fireEvent.pointerUp(leftHandle, { pointerId: 3, clientY: 2 });
                expect(pushUndoEntry).toHaveBeenCalledTimes(1);

                const redoFn = vi.mocked(pushUndoEntry).mock.lastCall?.[2];
                redoFn!();
                expect(setValues).toHaveBeenCalledWith('clip-1', [{ noteId: 'n1', velocity: 127 }]);
                expect(setValues).toHaveBeenCalledWith('clip-2', [{ noteId: 'n2', velocity: 94 }]);

                const undoFn = vi.mocked(pushUndoEntry).mock.lastCall?.[1];
                undoFn!();
                expect(setValues).toHaveBeenCalledWith('clip-1', [{ noteId: 'n1', velocity: 100 }]);
                expect(setValues).toHaveBeenCalledWith('clip-2', [{ noteId: 'n2', velocity: 80 }]);
            });
        });

        describe('touch, pen, and interrupted drags', () => {
            const readVelocity = (noteId: string): number | undefined =>
                (laneMocks.midiState.notesByClipId['clip-1'] ?? []).find((note) => note.id === noteId)?.velocity;

            const setVisibility = (state: 'visible' | 'hidden'): void => {
                Object.defineProperty(document, 'visibilityState', {
                    configurable: true,
                    get: () => state,
                });
            };

            it('paints from a touch pointer, not only from a mouse', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);

                fireEvent.pointerDown(getCanvas(), {
                    pointerId: 7,
                    pointerType: 'touch',
                    clientX: 10,
                    clientY: 2,
                });

                expect(liveSetValue).toHaveBeenCalledWith('clip-1', 'n1', 127);
            });

            it('opts every touch surface out of the browser pan/zoom gesture', () => {
                seedNotes([makeNote('n1', 0, 100), makeNote('n3', 4, 100)]);
                const { container } = render(
                    <NotePropertyLane
                        {...defaultProps}
                        setValue={liveSetValue}
                        selectedNoteIds={new Set(['n1', 'n3'])}
                    />
                );

                // Without touch-action: none the browser claims the stroke for panning and
                // cancels it mid-gesture, so touch editing never completes.
                const lane = screen.getByRole('group');
                expect(lane.style.touchAction).toBe('none');
                expect(getCanvas().style.touchAction).toBe('none');

                const handles = container.querySelectorAll<HTMLElement>('div.cursor-ns-resize');
                expect(handles).toHaveLength(2);
                expect(handles[0]!.style.touchAction).toBe('none');
                expect(handles[1]!.style.touchAction).toBe('none');
            });

            it('takes pointer capture before the gesture writes its first value', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                const capture = vi.spyOn(HTMLElement.prototype, 'setPointerCapture');
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);

                fireEvent.pointerDown(getCanvas(), { pointerId: 4, clientX: 10, clientY: 2 });

                // A write that lands before the gesture has an owner can be stranded with no
                // undo entry if capture then fails.
                expect(capture.mock.invocationCallOrder[0]!).toBeLessThan(liveSetValue.mock.invocationCallOrder[0]!);
                capture.mockRestore();
            });

            it('takes pointer capture before the shift+drag ramp writes its first value', () => {
                seedNotes([makeNote('n1', 0, 100), makeNote('n3', 4, 100)]);
                const capture = vi.spyOn(HTMLElement.prototype, 'setPointerCapture');
                render(
                    <NotePropertyLane
                        {...defaultProps}
                        setValue={liveSetValue}
                        selectedNoteIds={new Set(['n1', 'n3'])}
                    />
                );

                fireEvent.pointerDown(getCanvas(), { pointerId: 4, clientX: 10, clientY: 2, shiftKey: true });

                expect(capture.mock.invocationCallOrder[0]!).toBeLessThan(liveSetValue.mock.invocationCallOrder[0]!);
                capture.mockRestore();
            });

            it('ignores a right-button press so the context menu is not also an edit', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, button: 2, clientX: 10, clientY: 2 });

                expect(liveSetValue).not.toHaveBeenCalled();

                // …and no gesture was latched, so the next primary press still works.
                fireEvent.pointerDown(canvas, { pointerId: 2, button: 0, clientX: 10, clientY: 2 });
                expect(readVelocity('n1')).toBe(127);
            });

            it('ignores a right-button press on a ramp handle', () => {
                seedNotes([makeNote('n1', 0, 100), makeNote('n3', 4, 100)]);
                const { container } = render(
                    <NotePropertyLane
                        {...defaultProps}
                        setValue={liveSetValue}
                        selectedNoteIds={new Set(['n1', 'n3'])}
                    />
                );
                const handle = container.querySelectorAll('div.cursor-ns-resize')[1]!;

                fireEvent.pointerDown(handle, { pointerId: 3, button: 2, clientY: 81 });
                fireEvent.pointerMove(handle, { pointerId: 3, clientY: 2 });

                expect(liveSetValue).not.toHaveBeenCalled();
            });

            it('a ramp drag survives the handles unmounting mid-gesture', () => {
                seedNotes([makeNote('n1', 0, 100), makeNote('n3', 4, 100)]);
                const view = render(
                    <NotePropertyLane
                        {...defaultProps}
                        setValue={liveSetValue}
                        selectedNoteIds={new Set(['n1', 'n3'])}
                    />
                );
                const handle = view.container.querySelectorAll('div.cursor-ns-resize')[1]!;

                fireEvent.pointerDown(handle, { pointerId: 3, pointerType: 'touch', clientY: 44 });
                fireEvent.pointerMove(handle, { pointerId: 3, clientY: 2 });
                expect(readVelocity('n3')).toBe(127);

                // Selection drops to one note, so both handles — and anything bound to them — unmount.
                view.rerender(
                    <NotePropertyLane {...defaultProps} setValue={liveSetValue} selectedNoteIds={new Set(['n1'])} />
                );
                expect(view.container.querySelectorAll('div.cursor-ns-resize')).toHaveLength(0);

                // The release now lands on the lane itself; it must still commit the gesture.
                fireEvent.pointerUp(screen.getByRole('group'), { pointerId: 3, clientY: 2 });

                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Change velocity ramp',
                    expect.any(Function),
                    expect.any(Function)
                );
            });

            it('a paint drag still accepts a release that lands on the lane, not the canvas', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);

                fireEvent.pointerDown(getCanvas(), { pointerId: 1, clientX: 10, clientY: 2 });
                fireEvent.pointerUp(screen.getByRole('group'), { pointerId: 1, clientX: 10, clientY: 2 });

                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Change velocity',
                    expect.any(Function),
                    expect.any(Function)
                );
            });

            it('losing capture without a release finalizes the gesture', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 2 });
                fireEvent.lostPointerCapture(canvas, { pointerId: 1 });

                expect(pushUndoEntry).toHaveBeenCalledTimes(1);

                liveSetValue.mockClear();
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 10, clientY: 144 });
                expect(liveSetValue).not.toHaveBeenCalled();
            });

            it('paints from a pen pointer and follows it across notes', () => {
                seedNotes([makeNote('n1', 0, 100), makeNote('n2', 2, 100)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 9, pointerType: 'pen', clientX: 10, clientY: 2 });
                fireEvent.pointerMove(canvas, { pointerId: 9, pointerType: 'pen', clientX: 90, clientY: 144 });

                expect(readVelocity('n1')).toBe(127);
                expect(readVelocity('n2')).toBe(0);
            });

            it('pointercancel ends the paint drag, commits the undo entry, and stops further painting', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 2 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 10, clientY: 81 });
                expect(readVelocity('n1')).toBe(63);

                fireEvent.pointerCancel(canvas, { pointerId: 1 });
                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Change velocity',
                    expect.any(Function),
                    expect.any(Function)
                );

                liveSetValue.mockClear();
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 10, clientY: 144 });
                expect(liveSetValue).not.toHaveBeenCalled();

                // The trailing pointerup the browser still delivers must not commit a second entry.
                fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 10, clientY: 144 });
                expect(pushUndoEntry).toHaveBeenCalledTimes(1);
            });

            it('commits the drag even when releasing capture throws', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 2 });

                // Browsers throw InvalidPointerId when capture was already dropped (e.g. on cancel).
                const release = vi.spyOn(canvas, 'releasePointerCapture').mockImplementation(() => {
                    throw new DOMException('InvalidPointerId', 'NotFoundError');
                });
                fireEvent.pointerCancel(canvas, { pointerId: 1 });
                release.mockRestore();

                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Change velocity',
                    expect.any(Function),
                    expect.any(Function)
                );
            });

            it('hiding the tab finalizes a latched paint drag', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 2 });
                expect(readVelocity('n1')).toBe(127);

                setVisibility('hidden');
                fireEvent(document, new Event('visibilitychange'));
                setVisibility('visible');

                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Change velocity',
                    expect.any(Function),
                    expect.any(Function)
                );

                liveSetValue.mockClear();
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 10, clientY: 144 });
                expect(liveSetValue).not.toHaveBeenCalled();
            });

            it('a still-visible tab firing visibilitychange leaves the drag running', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 2 });
                setVisibility('visible');
                fireEvent(document, new Event('visibilitychange'));

                expect(pushUndoEntry).not.toHaveBeenCalled();

                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 10, clientY: 144 });
                expect(readVelocity('n1')).toBe(0);
            });

            it('losing window focus finalizes a latched paint drag', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 2 });
                fireEvent(window, new Event('blur'));

                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Change velocity',
                    expect.any(Function),
                    expect.any(Function)
                );

                liveSetValue.mockClear();
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 10, clientY: 144 });
                expect(liveSetValue).not.toHaveBeenCalled();
            });

            it('a second finger releasing does not end the drag owned by the first', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, pointerType: 'touch', clientX: 10, clientY: 2 });
                fireEvent.pointerUp(canvas, { pointerId: 2, pointerType: 'touch', clientX: 10, clientY: 144 });

                expect(pushUndoEntry).not.toHaveBeenCalled();

                fireEvent.pointerMove(canvas, { pointerId: 1, pointerType: 'touch', clientX: 10, clientY: 144 });
                expect(readVelocity('n1')).toBe(0);
            });

            it('a second finger moving does not steer the drag owned by the first', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, pointerType: 'touch', clientX: 10, clientY: 2 });
                fireEvent.pointerMove(canvas, { pointerId: 2, pointerType: 'touch', clientX: 10, clientY: 144 });

                expect(readVelocity('n1')).toBe(127);
            });

            it('a second pointerdown while a drag is live does not restart the gesture', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, pointerType: 'touch', clientX: 10, clientY: 2 });
                fireEvent.pointerDown(canvas, { pointerId: 2, pointerType: 'touch', clientX: 10, clientY: 144 });

                // The second contact must not have painted, nor taken ownership of the gesture.
                expect(readVelocity('n1')).toBe(127);

                fireEvent.pointerMove(canvas, { pointerId: 1, pointerType: 'touch', clientX: 10, clientY: 81 });
                expect(readVelocity('n1')).toBe(63);
            });

            // jsdom's setPointerCapture is a no-op stub, so these two establish
            // only that the call is made with the gesture's pointer id — no test
            // in this repo can prove the browser actually retargets events.
            it('calls setPointerCapture on the canvas with the pressing pointer id', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                const capture = vi.spyOn(HTMLElement.prototype, 'setPointerCapture');
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);

                fireEvent.pointerDown(getCanvas(), { pointerId: 4, clientX: 10, clientY: 2 });

                expect(capture).toHaveBeenCalledWith(4);
                capture.mockRestore();
            });

            it('pointercancel ends a ramp-handle drag and commits the undo entry', () => {
                seedNotes([makeNote('n1', 0, 100), makeNote('n3', 4, 100)]);
                const { container } = render(
                    <NotePropertyLane
                        {...defaultProps}
                        setValue={liveSetValue}
                        selectedNoteIds={new Set(['n1', 'n3'])}
                    />
                );
                const handle = container.querySelectorAll('div.cursor-ns-resize')[1]!;

                fireEvent.pointerDown(handle, { pointerId: 3, pointerType: 'touch', clientY: 44 });
                fireEvent.pointerMove(handle, { pointerId: 3, pointerType: 'touch', clientY: 2 });
                expect(readVelocity('n3')).toBe(127);

                fireEvent.pointerCancel(handle, { pointerId: 3 });
                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Change velocity ramp',
                    expect.any(Function),
                    expect.any(Function)
                );

                liveSetValue.mockClear();
                fireEvent.pointerMove(handle, { pointerId: 3, pointerType: 'touch', clientY: 144 });
                expect(liveSetValue).not.toHaveBeenCalled();
            });

            it('a second handle pressed mid-drag does not steal the gesture from the first', () => {
                seedNotes([makeNote('n1', 0, 100), makeNote('n3', 4, 100)]);
                const { container } = render(
                    <NotePropertyLane
                        {...defaultProps}
                        setValue={liveSetValue}
                        selectedNoteIds={new Set(['n1', 'n3'])}
                    />
                );
                const handles = container.querySelectorAll('div.cursor-ns-resize');

                fireEvent.pointerDown(handles[0]!, { pointerId: 3, pointerType: 'touch', clientY: 44 });
                fireEvent.pointerDown(handles[1]!, { pointerId: 4, pointerType: 'touch', clientY: 81 });

                // Still the left handle's gesture: dragging pointer 3 to the top lifts n1, not n3.
                fireEvent.pointerMove(handles[0]!, { pointerId: 3, pointerType: 'touch', clientY: 2 });
                expect(readVelocity('n1')).toBe(127);
                expect(readVelocity('n3')).toBe(100);
            });

            it('calls setPointerCapture on the ramp handle that was pressed, not the canvas', () => {
                seedNotes([makeNote('n1', 0, 100), makeNote('n3', 4, 100)]);
                const { container } = render(
                    <NotePropertyLane
                        {...defaultProps}
                        setValue={liveSetValue}
                        selectedNoteIds={new Set(['n1', 'n3'])}
                    />
                );
                const handle = container.querySelectorAll('div.cursor-ns-resize')[0]!;
                const capture = vi.spyOn(handle, 'setPointerCapture');

                fireEvent.pointerDown(handle, { pointerId: 5, clientY: 44 });

                expect(capture).toHaveBeenCalledWith(5);
                capture.mockRestore();

                // …and the left handle finalizes on cancel just like the right one.
                fireEvent.pointerMove(handle, { pointerId: 5, clientY: 2 });
                expect(readVelocity('n1')).toBe(127);

                fireEvent.pointerCancel(handle, { pointerId: 5 });
                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Change velocity ramp',
                    expect.any(Function),
                    expect.any(Function)
                );

                liveSetValue.mockClear();
                fireEvent.pointerMove(handle, { pointerId: 5, clientY: 144 });
                expect(liveSetValue).not.toHaveBeenCalled();
            });

            it('moving over the lane without pressing writes nothing', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);

                fireEvent.pointerMove(getCanvas(), { pointerId: 1, clientX: 10, clientY: 2 });

                expect(liveSetValue).not.toHaveBeenCalled();
            });

            it('unmounting mid-drag commits the undo entry rather than dropping it', () => {
                seedNotes([makeNote('n1', 0, 100)]);
                const view = render(<NotePropertyLane {...defaultProps} setValue={liveSetValue} />);

                fireEvent.pointerDown(getCanvas(), { pointerId: 1, clientX: 10, clientY: 2 });
                expect(pushUndoEntry).not.toHaveBeenCalled();

                view.unmount();

                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Change velocity',
                    expect.any(Function),
                    expect.any(Function)
                );
            });
        });
    });

    describe('viewport-sized backing store', () => {
        // PianoRoll derives `beatWidth = Math.max(1, 40 * zoom)` and its toolbar
        // zoom slider tops out at 400%, so this is the widest beat a user can
        // ask for — the setting at which a content-sized backing store used to
        // run out of canvas.
        const BEAT_WIDTH_AT_400_PERCENT = 160;
        // Chromium refuses a canvas whose width or height exceeds this.
        const MAX_CANVAS_DIMENSION = 32_767;
        // PianoRoll's expression panel is `h-32`.
        const LANE_HEIGHT = 128;
        const VIEWPORT_WIDTH = 1_200;
        // A 256-bar clip, the length the old sizing asked ~84 MB of backing
        // store for in order to show ~1200 px of it.
        const LONG_CLIP_BEATS = 1_024;

        const geometry = { scrollLeft: 0, contentWidth: 0 };
        let rectSpy: { mockRestore: () => void };
        let originalDpr: number;

        beforeEach(() => {
            originalDpr = window.devicePixelRatio;
            // The canvas is pinned to the viewport by `position: sticky`, so its
            // box stays at the scrollport's left edge however far the lane is
            // scrolled; the lane root spans the whole content and slides left
            // with the scroll. Reading one where the other is meant is a
            // scroll-sized error, which is what these tests are here to catch.
            rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function mockRect(
                this: HTMLElement
            ) {
                return this.tagName === 'CANVAS'
                    ? new DOMRect(0, 0, VIEWPORT_WIDTH, LANE_HEIGHT)
                    : new DOMRect(-geometry.scrollLeft, 0, geometry.contentWidth, LANE_HEIGHT);
            });
        });

        afterEach(() => {
            rectSpy.mockRestore();
            Object.defineProperty(window, 'devicePixelRatio', { value: originalDpr, configurable: true });
        });

        const setDevicePixelRatio = (dpr: number): void => {
            Object.defineProperty(window, 'devicePixelRatio', { value: dpr, configurable: true });
        };

        for (const dpr of [2, 3]) {
            it(`draws and hit-tests a note past beat 100 at 400% zoom on a ${dpr}x display`, () => {
                setDevicePixelRatio(dpr);
                // Beat 120 is past the reach of the old sizing at this zoom on
                // both displays: 32767 / (160 * 2) ≈ 102 beats on 2x, and
                // 32767 / (160 * 3) ≈ 68 beats on 3x.
                const noteBeat = 120;
                const noteX = noteBeat * BEAT_WIDTH_AT_400_PERCENT;
                geometry.contentWidth = LONG_CLIP_BEATS * BEAT_WIDTH_AT_400_PERCENT;
                // Scroll so the note sits 400 px into the visible slice.
                geometry.scrollLeft = noteX - 400;
                seedNotes([makeNote('n-tail', noteBeat, 100)]);
                const fillRect = vi.spyOn(ctx2d, 'fillRect');

                render(
                    <NotePropertyLane
                        {...defaultProps}
                        beatWidth={BEAT_WIDTH_AT_400_PERCENT}
                        scrollRef={scrollContainer(geometry.scrollLeft, VIEWPORT_WIDTH)}
                        setValue={liveSetValue}
                    />
                );

                const canvas = getCanvas();
                // Sized from the viewport, so neither clip length nor zoom can
                // push it past what the browser will allocate.
                expect(canvas.width).toBe(VIEWPORT_WIDTH * dpr);
                expect(canvas.width).toBeLessThanOrEqual(MAX_CANVAS_DIMENSION);

                // Drawn: the bar is emitted in content coordinates, which the
                // scroll translate maps onto the visible slice.
                expect(fillRect).toHaveBeenCalledWith(
                    noteX + 0.5,
                    expect.any(Number),
                    BEAT_WIDTH_AT_400_PERCENT - 1,
                    expect.any(Number)
                );

                // Hit-testable: a press 410 px into the viewport lands on it.
                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 410, clientY: 2 });
                expect(liveSetValue).toHaveBeenCalledWith('clip-1', 'n-tail', 127);
            });
        }

        it('repaints the newly visible slice when the lane scrolls', () => {
            setDevicePixelRatio(2);
            const noteX = 120 * BEAT_WIDTH_AT_400_PERCENT;
            geometry.contentWidth = LONG_CLIP_BEATS * BEAT_WIDTH_AT_400_PERCENT;
            const fillRect = vi.spyOn(ctx2d, 'fillRect');
            const fillText = vi.spyOn(ctx2d, 'fillText');
            const barArgs = [noteX + 0.5, expect.any(Number), BEAT_WIDTH_AT_400_PERCENT - 1, expect.any(Number)];

            const takePaint = () => {
                const paint = { rects: [...fillRect.mock.calls], texts: [...fillText.mock.calls] };
                fillRect.mockClear();
                fillText.mockClear();
                return paint;
            };
            const paintAcrossScroll = (notes: Parameters<typeof seedNotes>[0]) => {
                geometry.scrollLeft = 0;
                seedNotes(notes);
                const scrollRef = scrollContainer(0, VIEWPORT_WIDTH);
                takePaint();
                const view = render(
                    <NotePropertyLane {...defaultProps} beatWidth={BEAT_WIDTH_AT_400_PERCENT} scrollRef={scrollRef} />
                );
                const atStart = takePaint();

                geometry.scrollLeft = noteX - 400;
                scrollRef.current.scrollLeft = geometry.scrollLeft;
                fireEvent.scroll(scrollRef.current);
                const scrolled = takePaint();

                view.unmount();
                return { atStart, scrolled };
            };
            // A note in the first slice keeps both lanes past the empty-lane hint.
            const head = makeNote('n-head', 1, 100);

            const without = paintAcrossScroll([head]);
            const withTail = paintAcrossScroll([head, makeNote('n-tail', 120, 100)]);

            // Beat 120 is far outside the first 1200 px, so it adds nothing there.
            expect(withTail.atStart).toEqual(without.atStart);
            // Scrolled into view, it adds its bar and its number.
            expect(without.scrolled.rects).not.toContainEqual(barArgs);
            expect(withTail.scrolled.rects).toContainEqual(barArgs);
            expect(withTail.scrolled.texts.length).toBeGreaterThan(without.scrolled.texts.length);
        });

        it('a press lands on the note it is over, not on the beat that pixel held before the scroll', () => {
            setDevicePixelRatio(1);
            // n1 covers content x 81–119 at a 40 px beat; n2 covers 481–519.
            seedNotes([makeNote('n1', 2, 100), makeNote('n2', 12, 100)]);
            geometry.contentWidth = 20 * 40;
            geometry.scrollLeft = 0;

            const unscrolled = render(
                <NotePropertyLane
                    {...defaultProps}
                    scrollRef={scrollContainer(0, VIEWPORT_WIDTH)}
                    setValue={liveSetValue}
                />
            );
            fireEvent.pointerDown(getCanvas(), { pointerId: 1, clientX: 100, clientY: 2 });
            expect(liveSetValue).toHaveBeenCalledWith('clip-1', 'n1', 127);
            fireEvent.pointerUp(getCanvas(), { pointerId: 1, clientX: 100, clientY: 2 });
            unscrolled.unmount();
            liveSetValue.mockClear();

            // Scroll 40 px. n1 now sits at screen x 41–79, so the press that
            // still finds it moved with it…
            geometry.scrollLeft = 40;
            render(
                <NotePropertyLane
                    {...defaultProps}
                    scrollRef={scrollContainer(40, VIEWPORT_WIDTH)}
                    setValue={liveSetValue}
                />
            );
            fireEvent.pointerDown(getCanvas(), { pointerId: 2, clientX: 60, clientY: 2 });
            expect(liveSetValue).toHaveBeenCalledWith('clip-1', 'n1', 127);
            fireEvent.pointerUp(getCanvas(), { pointerId: 2, clientX: 60, clientY: 2 });

            // …and the screen position it used to occupy is now content x 140,
            // which is past n1's end and short of n2's start, so it writes
            // nothing. Drop the scroll offset and this press hits n1 again.
            liveSetValue.mockClear();
            fireEvent.pointerDown(getCanvas(), { pointerId: 3, clientX: 100, clientY: 2 });
            expect(liveSetValue).not.toHaveBeenCalled();
        });

        it('keeps scroll listeners and ResizeObserver attached across note/selection re-renders and disconnects on unmount', () => {
            const scrollRef = scrollContainer(0, 200);
            const addSpy = vi.spyOn(scrollRef.current, 'addEventListener');
            const removeSpy = vi.spyOn(scrollRef.current, 'removeEventListener');
            const observeSpy = vi.fn();
            const disconnectSpy = vi.fn();
            const originalResizeObserver = globalThis.ResizeObserver;
            class FakeResizeObserver {
                observe = observeSpy;
                disconnect = disconnectSpy;
                unobserve = vi.fn();
            }
            globalThis.ResizeObserver = FakeResizeObserver;
            try {
                seedNotes([makeNote('n1', 0, 100)]);
                const { rerender, unmount } = render(
                    <NotePropertyLane {...defaultProps} scrollRef={scrollRef} setValue={liveSetValue} />
                );
                const watched = [scrollRef.current, screen.getByRole('group')];
                expect(addSpy).toHaveBeenCalledTimes(1);
                expect(removeSpy).toHaveBeenCalledTimes(0);
                expect(observeSpy.mock.calls.map(([target]) => target)).toEqual(watched);
                expect(disconnectSpy).toHaveBeenCalledTimes(0);

                seedNotes([makeNote('n1', 0, 42)]);
                rerender(
                    <NotePropertyLane
                        {...defaultProps}
                        scrollRef={scrollRef}
                        selectedNoteIds={new Set(['n1'])}
                        setValue={liveSetValue}
                    />
                );
                expect(addSpy).toHaveBeenCalledTimes(1);
                expect(removeSpy).toHaveBeenCalledTimes(0);
                expect(observeSpy).toHaveBeenCalledTimes(2);
                expect(disconnectSpy).toHaveBeenCalledTimes(0);

                const fillTextSpy = vi.spyOn(ctx2d, 'fillText');
                fillTextSpy.mockClear();
                fireEvent.scroll(scrollRef.current);
                expect(fillTextSpy.mock.calls.map(([text]) => text)).toEqual(['4', '2']);
                fillTextSpy.mockRestore();

                unmount();
                expect(removeSpy).toHaveBeenCalledTimes(1);
                expect(disconnectSpy).toHaveBeenCalledTimes(1);
            } finally {
                addSpy.mockRestore();
                removeSpy.mockRestore();
                globalThis.ResizeObserver = originalResizeObserver;
            }
        });
    });
});
