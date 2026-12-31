import { type ReactElement } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { takeLaneStore, type TakeLaneStoreState } from '#/modules/Arrangement/stores';
import { startNoteExpression } from '#/modules/AudioEngine/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, redo, undo } from '#/modules/Command/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { projectPianoRollTakeNotes } from '#/modules/MIDI/useCases';
import { HIGH_RESOLUTION_MAX, MAX_MIDI_DATA_7BIT, PITCH_BEND_CENTER } from '#/utils/midiData';

import { bareClipEditor } from '../../../__tests__/pianoRollEditor';
import { PressureLane } from '../AutomationLane/PressureLane';
import { SlideLane } from '../AutomationLane/SlideLane';
import { PianoRoll } from '../ClipView/PianoRoll';

const { toolbarPropsRef, trackState } = vi.hoisted(() => {
    const toolbar: { current: Record<string, unknown> | null } = { current: null };
    return {
        toolbarPropsRef: toolbar,
        trackState: {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'midi',
                    color: 'oklch(0.5 0.1 200)',
                    clips: [{ id: 'clip-1', trackId: 'track-1', type: 'midi', startBeat: 0, endBeat: 16 }],
                    devices: [],
                },
            ],
            selectedTrackId: null,
        },
    };
});

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: {
        get value() {
            return trackState;
        },
        getSnapshot: () => trackState,
        subscribe: () => () => {},
        subscribeReact: () => () => {},
    },
}));

vi.mock('#/utils/UI/resolveToken', () => ({ resolveToken: vi.fn(() => '#151515') }));

vi.mock('../../hooks/usePianoRollRenderer', () => ({ usePianoRollRenderer: vi.fn(() => vi.fn()) }));

vi.mock('../../hooks/usePianoRollInteractions', () => ({
    usePianoRollInteractions: vi.fn(() => ({
        handleMouseDown: vi.fn(),
        handleMouseMove: vi.fn(),
        handleMouseUp: vi.fn(),
        handleDoubleClick: vi.fn(),
        handleKeyDown: vi.fn(),
        handleContextMenu: vi.fn(),
        ctxMenu: null,
        setCtxMenu: vi.fn(),
        hoverCursor: 'crosshair',
    })),
}));

vi.mock('../ClipView/PianoRollToolbar', () => ({
    PianoRollToolbar: (props: Record<string, unknown>) => {
        toolbarPropsRef.current = props;
        return null;
    },
}));

vi.mock('../ClipView/PianoRollContextMenu', () => ({ PianoRollContextMenu: () => null }));

// `undo` and `redo` wait on ports the composition root registers.
fillCommandRegisteredPorts();

type Property = 'pitchBend' | 'pressure' | 'slide';

type Note = {
    id: string;
    pitch: number;
    startBeat: number;
    duration: number;
    velocity: number;
    pitchBend?: number;
    pressure?: number;
    slide?: number;
    expression?: Partial<Record<Property, { offsetBeats: number; value: number }[]>>;
};

const makeNote = (id: string, startBeat: number): Note => ({
    id,
    pitch: 60,
    startBeat,
    duration: 1,
    velocity: 100,
});

/** `absent` holds no value for the property; `zero` stores 0. */
const absentAndZero = (property: Property): Note[] => [
    makeNote('absent', 0),
    { ...makeNote('zero', 2), [property]: 0 },
];

const rampNotes = (property: Property): Note[] => [...absentAndZero(property), makeNote('absent-last', 4)];

const seedNotes = (notes: Note[]): void => {
    midiStore.set({ notesByClipId: { 'clip-1': notes }, ccByClipId: {}, pitchBendByClipId: {} });
};

const storedNotes = (): Note[] => midiStore.value?.notesByClipId['clip-1'] ?? [];

const storedNote = (id: string): Note => {
    const note = storedNotes().find((candidate) => candidate.id === id);
    if (!note) {
        throw new Error(`Expected note ${id}`);
    }
    return note;
};

const historyLength = (): number => undoHistoryStore.value?.past.length ?? 0;

const undoStep = async (): Promise<void> => {
    await act(async () => {
        await undo();
    });
};

const redoStep = async (): Promise<void> => {
    await act(async () => {
        await redo();
    });
};

// Lane geometry: 144px tall with 17px free on top, so a pointer at clientY writes the value 144 - clientY.
const yForValue = (value: number): number => 144 - value;
/** Where the ramp handle of a note without the property sits: no bend for pitch bend, else 0. */
const unsetY = (property: Property): number => {
    if (property === 'pitchBend') {
        return yForValue((PITCH_BEND_CENTER / HIGH_RESOLUTION_MAX) * MAX_MIDI_DATA_7BIT);
    }
    return yForValue(0);
};
/** Middle of the bar of a note starting on `beat`, at 40px per beat. */
const xForBeat = (beat: number): number => beat * 40 + 10;

const scrollContainer = (): { current: HTMLElement } => ({ current: document.createElement('div') });

const laneProps = (selectedNoteIds: Set<string>) => ({
    clipId: 'clip-1',
    trackId: 'track-1',
    selectedNoteIds,
    beatWidth: 40,
    scrollRef: scrollContainer(),
});

const mountPianoRollLane = (lane: Property | 'velocity', selectedNoteIds: Set<string>): HTMLElement => {
    render(
        <PianoRoll
            editor={bareClipEditor}
            clipId="clip-1"
            trackId="track-1"
            selectedNoteIds={selectedNoteIds}
            onSelectedNoteIdsChange={vi.fn()}
        />
    );
    const toolbarHandler = (name: string): ((value?: string) => void) => {
        const handler = toolbarPropsRef.current?.[name];
        if (typeof handler !== 'function') {
            throw new TypeError(`Expected toolbar prop "${name}" to be a function`);
        }
        return (value) => {
            handler(value);
        };
    };
    act(() => toolbarHandler('onToggleExpressionView')());
    act(() => toolbarHandler('onActiveExpressionLaneChange')(lane));
    return screen.getByLabelText(`${lane} lane`);
};

const mountLane = (lane: ReactElement, label: string): HTMLElement => {
    render(lane);
    return screen.getByLabelText(`${label} lane`);
};

type Surface = {
    name: string;
    property: Property;
    mount: (selectedNoteIds: Set<string>) => HTMLElement;
};

const surfaces: Surface[] = [
    {
        name: 'piano roll pitch bend lane',
        property: 'pitchBend',
        mount: (selected) => mountPianoRollLane('pitchBend', selected),
    },
    {
        name: 'piano roll pressure lane',
        property: 'pressure',
        mount: (selected) => mountPianoRollLane('pressure', selected),
    },
    { name: 'piano roll slide lane', property: 'slide', mount: (selected) => mountPianoRollLane('slide', selected) },
    {
        name: 'PressureLane',
        property: 'pressure',
        mount: (selected) => mountLane(<PressureLane {...laneProps(selected)} />, 'Pressure'),
    },
    {
        name: 'SlideLane',
        property: 'slide',
        mount: (selected) => mountLane(<SlideLane {...laneProps(selected)} />, 'Slide'),
    },
];

const canvasOf = (lane: HTMLElement): HTMLCanvasElement => {
    const canvas = lane.querySelector('canvas');
    if (!canvas) {
        throw new Error('Expected the lane canvas');
    }
    return canvas;
};

/** Press the `absent` bar and drag on to the `zero` bar, both at `value`, leaving the button down. */
const pressAndPaintBoth = (lane: HTMLElement, value: number): HTMLCanvasElement => {
    const canvas = canvasOf(lane);
    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: xForBeat(0), clientY: yForValue(value) });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: xForBeat(2), clientY: yForValue(value) });
    return canvas;
};

const release = (target: HTMLElement): void => {
    fireEvent.pointerUp(target, { pointerId: 1 });
};

describe('note expression lane undo', () => {
    beforeEach(() => {
        clearUndoHistory();
        takeLaneStore.set({ lanes: [] });
        toolbarPropsRef.current = null;
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 144));
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(300);
    });

    afterEach(() => {
        takeLaneStore.set({ lanes: [] });
        vi.restoreAllMocks();
    });

    describe.each(surfaces)('$name', ({ property, mount }) => {
        it('undoes a paint drag to the missing value and the stored 0, and redoes the dragged numbers', async () => {
            seedNotes(absentAndZero(property));
            release(pressAndPaintBoth(mount(new Set()), 100));
            const dragged = storedNotes();
            expect(storedNote('absent')[property]).not.toBeUndefined();
            expect(storedNote('zero')[property]).not.toBe(0);

            await undoStep();

            expect(storedNote('absent')).not.toHaveProperty(property);
            expect(storedNote('zero')[property]).toBe(0);

            await redoStep();

            expect(storedNotes()).toStrictEqual(dragged);
        });

        it('restores the missing value and the stored 0 on Escape, with no undo entry', () => {
            seedNotes(absentAndZero(property));
            pressAndPaintBoth(mount(new Set()), 100);
            expect(storedNote('absent')[property]).not.toBeUndefined();

            fireEvent.keyDown(window, { key: 'Escape' });

            expect(storedNote('absent')).not.toHaveProperty(property);
            expect(storedNote('zero')[property]).toBe(0);
            expect(historyLength()).toBe(0);
        });

        it('undoes a shift ramp over missing and stored values note by note', async () => {
            seedNotes(rampNotes(property));
            const lane = mount(new Set(['absent', 'zero', 'absent-last']));
            const canvas = canvasOf(lane);
            fireEvent.pointerDown(canvas, {
                pointerId: 1,
                shiftKey: true,
                clientX: xForBeat(4),
                clientY: yForValue(100),
            });
            release(canvas);
            const ramped = storedNotes();
            expect(ramped.every((note) => note[property] !== undefined)).toBe(true);

            await undoStep();

            expect(storedNotes()).toStrictEqual(rampNotes(property));

            await redoStep();

            expect(storedNotes()).toStrictEqual(ramped);
        });

        it('undoes a ramp handle drag over missing and stored values note by note', async () => {
            seedNotes(rampNotes(property));
            const lane = mount(new Set(['absent', 'zero', 'absent-last']));
            const leftHandle = lane.querySelector<HTMLElement>('div.rounded-full');
            if (!leftHandle) {
                throw new Error('Expected the left ramp handle');
            }
            fireEvent.pointerDown(leftHandle, { pointerId: 1, clientX: xForBeat(0), clientY: unsetY(property) });
            fireEvent.pointerMove(leftHandle, { pointerId: 1, clientX: xForBeat(0), clientY: yForValue(100) });
            release(leftHandle);
            const ramped = storedNotes();
            expect(ramped.every((note) => note[property] !== undefined)).toBe(true);

            await undoStep();

            expect(storedNotes()).toStrictEqual(rampNotes(property));

            await redoStep();

            expect(storedNotes()).toStrictEqual(ramped);
        });
    });

    // Pitch bend's fallback is drawn between two pointer rows, so no drag can land on it.
    describe.each(surfaces.filter((surface) => surface.property !== 'pitchBend'))('$name', ({ property, mount }) => {
        it('records a drag from a missing value to the drawn 0 and undoes it back to missing', async () => {
            seedNotes(absentAndZero(property));
            const canvas = canvasOf(mount(new Set()));
            fireEvent.pointerDown(canvas, { pointerId: 1, clientX: xForBeat(0), clientY: yForValue(0) });
            release(canvas);
            expect(storedNote('absent')[property]).toBe(0);
            expect(historyLength()).toBe(1);

            await undoStep();

            expect(storedNote('absent')).not.toHaveProperty(property);

            await redoStep();

            expect(storedNote('absent')[property]).toBe(0);
        });
    });

    it('undoes a velocity drag to the previous velocity', async () => {
        seedNotes(absentAndZero('pressure'));
        release(pressAndPaintBoth(mountPianoRollLane('velocity', new Set()), 40));
        expect(storedNotes().map((note) => note.velocity)).toEqual([40, 40]);

        await undoStep();

        expect(storedNotes()).toStrictEqual(absentAndZero('pressure'));
    });

    it('leaves a note under the clip pitch bend again after undoing its bend drag', async () => {
        const frameAtBeat = (beat: number): number => beat * 100;
        const startUnderClipBend = () =>
            startNoteExpression({
                note: storedNote('absent'),
                channelBend: [
                    {
                        beat: 0,
                        frame: 0,
                        recordedBeat: 0,
                        value: 2000,
                        rangeSemitones: 2,
                        channel: 0,
                        channelScoped: false,
                    },
                ],
                startBeat: 0,
                releaseFrame: 100,
                frameAtBeat,
            }).atStart?.pitchBend;
        seedNotes(absentAndZero('pitchBend'));
        release(pressAndPaintBoth(mountPianoRollLane('pitchBend', new Set()), 100));
        expect(startUnderClipBend()).toBeUndefined();

        await undoStep();

        expect(startUnderClipBend()).toBe(2000);
    });
});

describe('note expression lane undo with a note partly covered by a take', () => {
    const seedCoveringTake = (startBeat: number, endBeat: number): TakeLaneStoreState => {
        const state: TakeLaneStoreState = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 'track-1',
                    takes: [
                        {
                            id: 'take-1',
                            clipId: 'clip-1',
                            name: 'Take 1',
                            startBeat,
                            endBeat,
                            selected: true,
                            recordingPassIndex: 0,
                            midiSource: {
                                sourceClipId: 'original-1',
                                sourceEntryBeat: 0,
                                sourceEndBeat: 16,
                                phaseHeadBeat: 0,
                                passLengthBeats: 16,
                                rows: {
                                    notes: { present: true, value: [] },
                                    controlChanges: { present: true, value: [] },
                                    pitchBends: { present: true, value: [] },
                                },
                            },
                        },
                    ],
                    activeCompRegions: [{ startBeat, endBeat, takeId: 'take-1' }],
                },
            ],
        };
        takeLaneStore.set(state);
        return state;
    };

    const projectCoveredViewIds = (laneState: TakeLaneStoreState, notes: Note[]) =>
        projectPianoRollTakeNotes({ id: 'clip-1', startBeat: 0, endBeat: 16 }, 'track-1', laneState, notes);

    const curveValueFor = (property: Property): number => (property === 'pitchBend' ? 4096 : 80);

    const explicitScalarFor = (property: Property): number => (property === 'pitchBend' ? 0 : 10);

    const expectedLaneValueFor = (property: Property): number => {
        if (property === 'pitchBend') {
            return ((curveValueFor(property) + PITCH_BEND_CENTER) / HIGH_RESOLUTION_MAX) * MAX_MIDI_DATA_7BIT;
        }
        return curveValueFor(property);
    };

    const expectedStoredFromLane = (property: Property, laneValue: number): number => {
        const rounded = Math.round(laneValue);
        if (property === 'pitchBend') {
            return Math.round((rounded / MAX_MIDI_DATA_7BIT) * HIGH_RESOLUTION_MAX) - PITCH_BEND_CENTER;
        }
        return rounded;
    };

    const coveredAndOther = (property: Property, scalarMode: 'unset' | 'explicit', offsetBeats = 1): Note[] => {
        const covered: Note = {
            id: 'covered',
            pitch: 60,
            startBeat: 0,
            duration: 4,
            velocity: 100,
            expression: {
                [property]: [{ offsetBeats, value: curveValueFor(property) }],
            },
        };
        if (scalarMode === 'explicit') {
            covered[property] = explicitScalarFor(property);
        }
        return [covered, makeNote('other', 6)];
    };

    const rampHandle = (lane: HTMLElement, side: 'left' | 'right'): HTMLElement => {
        const handles = lane.querySelectorAll<HTMLElement>('div.rounded-full');
        const handle = handles[side === 'left' ? 0 : 1];
        if (!handle) {
            throw new Error(`Expected the ${side} ramp handle`);
        }
        return handle;
    };

    beforeEach(() => {
        clearUndoHistory();
        takeLaneStore.set({ lanes: [] });
        toolbarPropsRef.current = null;
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 144));
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(300);
    });

    afterEach(() => {
        takeLaneStore.set({ lanes: [] });
        vi.restoreAllMocks();
    });

    const lanes: Property[] = ['pressure', 'slide', 'pitchBend'];
    const scalarModes: Array<'unset' | 'explicit'> = ['unset', 'explicit'];

    describe.each(lanes)('piano roll %s lane', (property) => {
        describe.each(scalarModes)('with covered note scalar %s', (scalarMode) => {
            it('leaves the covered note untouched when dragging another note, through Undo and Redo', async () => {
                const before = coveredAndOther(property, scalarMode);
                const laneState = seedCoveringTake(0, 2);
                seedNotes(before);
                expect(projectCoveredViewIds(laneState, before).baseNotes[0]?.[property]).toBe(curveValueFor(property));

                const canvas = canvasOf(mountPianoRollLane(property, new Set()));
                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: xForBeat(6), clientY: yForValue(100) });
                release(canvas);
                const dragged = storedNotes();
                expect(storedNote('covered')).toStrictEqual(before[0]);
                expect(storedNote('other')[property]).not.toBeUndefined();

                await undoStep();

                expect(storedNotes()).toStrictEqual(before);

                await redoStep();

                expect(storedNotes()).toStrictEqual(dragged);
            });

            it('leaves the covered note untouched when Escape cancels dragging another note', () => {
                const before = coveredAndOther(property, scalarMode);
                seedCoveringTake(0, 2);
                seedNotes(before);

                const canvas = canvasOf(mountPianoRollLane(property, new Set()));
                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: xForBeat(6), clientY: yForValue(100) });
                expect(storedNote('other')[property]).not.toBeUndefined();

                fireEvent.keyDown(window, { key: 'Escape' });

                expect(storedNotes()).toStrictEqual(before);
                expect(historyLength()).toBe(0);
            });

            it('restores the stored covered note when undoing and redoing a drag on its shown tail', async () => {
                const before = coveredAndOther(property, scalarMode);
                seedCoveringTake(0, 2);
                seedNotes(before);

                const canvas = canvasOf(mountPianoRollLane(property, new Set()));
                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: xForBeat(2), clientY: yForValue(100) });
                release(canvas);
                const dragged = storedNotes();
                expect(storedNote('covered')[property]).toBe(expectedStoredFromLane(property, 100));
                expect(storedNote('covered').expression).toStrictEqual(before[0]!.expression);

                await undoStep();

                expect(storedNotes()).toStrictEqual(before);

                await redoStep();

                expect(storedNotes()).toStrictEqual(dragged);
            });

            it('restores the stored covered note when Escape cancels a drag on its shown tail', () => {
                const before = coveredAndOther(property, scalarMode);
                seedCoveringTake(0, 2);
                seedNotes(before);

                const canvas = canvasOf(mountPianoRollLane(property, new Set()));
                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: xForBeat(2), clientY: yForValue(100) });
                expect(storedNote('covered')[property]).toBe(expectedStoredFromLane(property, 100));

                fireEvent.keyDown(window, { key: 'Escape' });

                expect(storedNotes()).toStrictEqual(before);
                expect(historyLength()).toBe(0);
            });

            it('anchors a shift ramp on the shown tail value and restores the stored note on Undo and Redo', async () => {
                const before = coveredAndOther(property, scalarMode);
                const laneState = seedCoveringTake(0, 2);
                seedNotes(before);
                const projection = projectCoveredViewIds(laneState, before);
                const tailView = projection.baseNotes.find((note) => note.startBeat === 2);
                const otherView = projection.baseNotes.find((note) => note.startBeat === 6);
                if (!tailView || !otherView) {
                    throw new Error('Expected projected base tail note at beat 2 and other note at beat 6');
                }
                expect(projection.baseOwnersByViewId.get(tailView.id)?.row.id).toBe('covered');
                expect(projection.baseOwnersByViewId.get(otherView.id)?.row.id).toBe('other');

                const canvas = canvasOf(mountPianoRollLane(property, new Set([tailView.id, otherView.id])));
                fireEvent.pointerDown(canvas, {
                    pointerId: 1,
                    shiftKey: true,
                    clientX: xForBeat(6),
                    clientY: yForValue(100),
                });
                release(canvas);
                const ramped = storedNotes();
                const expectedAnchor = expectedStoredFromLane(property, expectedLaneValueFor(property));
                expect(storedNote('covered')[property]).toBe(expectedAnchor);
                expect(storedNote('other')[property]).toBe(expectedStoredFromLane(property, 100));

                await undoStep();

                expect(storedNotes()).toStrictEqual(before);

                await redoStep();

                expect(storedNotes()).toStrictEqual(ramped);
            });

            it('anchors a shift ramp on the shown tail value and restores the stored note on Escape', () => {
                const before = coveredAndOther(property, scalarMode);
                const laneState = seedCoveringTake(0, 2);
                seedNotes(before);
                const projection = projectCoveredViewIds(laneState, before);
                const tailView = projection.baseNotes.find((note) => note.startBeat === 2);
                const otherView = projection.baseNotes.find((note) => note.startBeat === 6);
                if (!tailView || !otherView) {
                    throw new Error('Expected projected base tail note at beat 2 and other note at beat 6');
                }

                const canvas = canvasOf(mountPianoRollLane(property, new Set([tailView.id, otherView.id])));
                fireEvent.pointerDown(canvas, {
                    pointerId: 1,
                    shiftKey: true,
                    clientX: xForBeat(6),
                    clientY: yForValue(100),
                });
                expect(storedNote('covered')[property]).toBe(
                    expectedStoredFromLane(property, expectedLaneValueFor(property))
                );

                fireEvent.keyDown(window, { key: 'Escape' });

                expect(storedNotes()).toStrictEqual(before);
                expect(historyLength()).toBe(0);
            });

            it('restores the stored covered note when undoing and escaping a ramp handle drag', async () => {
                const before = coveredAndOther(property, scalarMode);
                const laneState = seedCoveringTake(0, 2);
                seedNotes(before);
                const projection = projectCoveredViewIds(laneState, before);
                const tailView = projection.baseNotes.find((note) => note.startBeat === 2);
                const otherView = projection.baseNotes.find((note) => note.startBeat === 6);
                if (!tailView || !otherView) {
                    throw new Error('Expected projected base tail note at beat 2 and other note at beat 6');
                }

                const lane = mountPianoRollLane(property, new Set([tailView.id, otherView.id]));
                const rightHandle = rampHandle(lane, 'right');
                fireEvent.pointerDown(rightHandle, { pointerId: 1, clientX: xForBeat(6), clientY: unsetY(property) });
                fireEvent.pointerMove(rightHandle, { pointerId: 1, clientX: xForBeat(6), clientY: yForValue(100) });
                release(rightHandle);
                expect(storedNote('covered')[property]).toBe(
                    expectedStoredFromLane(property, expectedLaneValueFor(property))
                );

                await undoStep();

                expect(storedNotes()).toStrictEqual(before);

                fireEvent.pointerDown(rightHandle, { pointerId: 2, clientX: xForBeat(6), clientY: unsetY(property) });
                fireEvent.pointerMove(rightHandle, { pointerId: 2, clientX: xForBeat(6), clientY: yForValue(100) });
                expect(storedNote('covered')[property]).toBe(
                    expectedStoredFromLane(property, expectedLaneValueFor(property))
                );

                fireEvent.keyDown(window, { key: 'Escape' });

                expect(storedNotes()).toStrictEqual(before);
                expect(historyLength()).toBe(0);
            });

            it('restores the stored covered note when undoing and escaping a ramp handle drag on a split base-gap tail segment', async () => {
                const before = coveredAndOther(property, scalarMode, 2);
                const laneState = seedCoveringTake(1.5, 2.5);
                seedNotes(before);
                const projection = projectCoveredViewIds(laneState, before);
                const tailSegment = projection.baseNotes.find((note) => note.startBeat === 2.5);
                const otherView = projection.baseNotes.find((note) => note.startBeat === 6);
                if (!tailSegment || !otherView) {
                    throw new Error('Expected split base-gap tail segment at beat 2.5 and other note at beat 6');
                }
                expect(projection.baseOwnersByViewId.get(tailSegment.id)?.row.id).toBe('covered');
                expect(projection.baseOwnersByViewId.get(otherView.id)?.row.id).toBe('other');
                expect(tailSegment[property]).toBe(curveValueFor(property));

                const lane = mountPianoRollLane(property, new Set([tailSegment.id, otherView.id]));
                const rightHandle = rampHandle(lane, 'right');
                fireEvent.pointerDown(rightHandle, { pointerId: 1, clientX: xForBeat(6), clientY: unsetY(property) });
                fireEvent.pointerMove(rightHandle, { pointerId: 1, clientX: xForBeat(6), clientY: yForValue(100) });
                release(rightHandle);
                expect(storedNote('covered')[property]).toBe(
                    expectedStoredFromLane(property, expectedLaneValueFor(property))
                );

                await undoStep();

                expect(storedNotes()).toStrictEqual(before);

                fireEvent.pointerDown(rightHandle, { pointerId: 2, clientX: xForBeat(6), clientY: unsetY(property) });
                fireEvent.pointerMove(rightHandle, { pointerId: 2, clientX: xForBeat(6), clientY: yForValue(100) });
                fireEvent.keyDown(window, { key: 'Escape' });

                expect(storedNotes()).toStrictEqual(before);
                expect(historyLength()).toBe(0);
            });
        });
    });
});
