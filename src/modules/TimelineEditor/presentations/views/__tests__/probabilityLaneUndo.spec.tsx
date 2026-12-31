import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, redo, undo } from '#/modules/Command/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { restoreMidiClipNotes, transposeNotes } from '#/modules/MIDI/useCases';

import { ProbabilityLane } from '../AutomationLane/ProbabilityLane';

const { trackState } = vi.hoisted(() => ({
    trackState: {
        tracks: [
            {
                id: 'track-1',
                kind: 'midi',
                color: 'oklch(0.5 0.1 200)',
                clips: [{ id: 'clip-1', type: 'midi', startBeat: 0, endBeat: 16 }],
                devices: [],
            },
        ],
        selectedTrackId: null,
    },
}));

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

// `undo` and `redo` wait on ports the composition root registers.
fillCommandRegisteredPorts();

type Note = {
    id: string;
    pitch: number;
    startBeat: number;
    duration: number;
    velocity: number;
    probability?: number;
};

const makeNote = (id: string, startBeat: number): Note => ({
    id,
    pitch: 60,
    startBeat,
    duration: 1,
    velocity: 100,
});

/** `absent` holds no `probability` key; `stored100` stores 100 explicitly. */
const absentAndStored100 = (): Note[] => [makeNote('absent', 0), { ...makeNote('stored100', 2), probability: 100 }];

const rampNotes = (): Note[] => [...absentAndStored100(), makeNote('absent-last', 4)];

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

// Lane geometry: 144px tall with 17px free on top, so a pointer at clientY writes value 144 - clientY before clamping.
const yForValue = (value: number): number => 144 - value;
/** Middle of the bar of a note starting on `beat`, at 40px per beat. */
const xForBeat = (beat: number): number => beat * 40 + 10;

const mountProbabilityLane = (selectedNoteIds: Set<string>): HTMLElement => {
    render(
        <ProbabilityLane
            clipId="clip-1"
            trackId="track-1"
            selectedNoteIds={selectedNoteIds}
            beatWidth={40}
            scrollRef={{ current: document.createElement('div') }}
        />
    );
    return screen.getByLabelText('Probability lane');
};

const canvasOf = (lane: HTMLElement): HTMLCanvasElement => {
    const canvas = lane.querySelector('canvas');
    if (!canvas) {
        throw new Error('Expected the lane canvas');
    }
    return canvas;
};

/** Press the `absent` bar and drag on to the `stored100` bar, both at `value`, leaving the button down. */
const pressAndPaintBoth = (lane: HTMLElement, value: number): HTMLCanvasElement => {
    const canvas = canvasOf(lane);
    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: xForBeat(0), clientY: yForValue(value) });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: xForBeat(2), clientY: yForValue(value) });
    return canvas;
};

const release = (target: HTMLElement): void => {
    fireEvent.pointerUp(target, { pointerId: 1 });
};

describe('ProbabilityLane undo', () => {
    beforeEach(() => {
        clearUndoHistory();
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 144));
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(300);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('undoes a paint drag to the missing value and the stored 100, and redoes the dragged values', async () => {
        seedNotes(absentAndStored100());
        release(pressAndPaintBoth(mountProbabilityLane(new Set()), 50));
        expect(storedNote('absent').probability).toBe(50);
        expect(storedNote('stored100').probability).toBe(50);

        await undoStep();

        expect(storedNote('absent')).not.toHaveProperty('probability');
        expect(storedNote('stored100').probability).toBe(100);

        await redoStep();

        expect(storedNote('absent').probability).toBe(50);
        expect(storedNote('stored100').probability).toBe(50);

        await undoStep();

        expect(storedNote('absent')).not.toHaveProperty('probability');
        expect(storedNote('stored100').probability).toBe(100);
    });

    it('records a drag from a missing value to the drawn 100 and undoes it back to missing', async () => {
        seedNotes(absentAndStored100());
        const canvas = canvasOf(mountProbabilityLane(new Set()));
        fireEvent.pointerDown(canvas, { pointerId: 1, clientX: xForBeat(0), clientY: yForValue(100) });
        release(canvas);
        expect(storedNote('absent').probability).toBe(100);
        expect(historyLength()).toBe(1);

        await undoStep();

        expect(storedNote('absent')).not.toHaveProperty('probability');

        await redoStep();

        expect(storedNote('absent').probability).toBe(100);

        await undoStep();

        expect(storedNote('absent')).not.toHaveProperty('probability');
    });

    it('records a clamped drag above 100 from a missing value and undoes it back to missing', async () => {
        seedNotes(absentAndStored100());
        const canvas = canvasOf(mountProbabilityLane(new Set()));
        fireEvent.pointerDown(canvas, { pointerId: 1, clientX: xForBeat(0), clientY: yForValue(120) });
        release(canvas);
        expect(storedNote('absent').probability).toBe(100);
        expect(historyLength()).toBe(1);

        await undoStep();

        expect(storedNote('absent')).not.toHaveProperty('probability');

        await redoStep();

        expect(storedNote('absent').probability).toBe(100);

        await undoStep();

        expect(storedNote('absent')).not.toHaveProperty('probability');
    });

    it('restores the missing value and the stored 100 on Escape after dragging to 50, with no undo entry', () => {
        seedNotes(absentAndStored100());
        pressAndPaintBoth(mountProbabilityLane(new Set()), 50);
        expect(storedNote('absent').probability).toBe(50);

        fireEvent.keyDown(window, { key: 'Escape' });

        expect(storedNote('absent')).not.toHaveProperty('probability');
        expect(storedNote('stored100').probability).toBe(100);
        expect(historyLength()).toBe(0);
    });

    it('restores the missing value on Escape after dragging it to the drawn 100, with no undo entry', () => {
        seedNotes(absentAndStored100());
        const canvas = canvasOf(mountProbabilityLane(new Set()));
        fireEvent.pointerDown(canvas, { pointerId: 1, clientX: xForBeat(0), clientY: yForValue(100) });
        expect(storedNote('absent').probability).toBe(100);

        fireEvent.keyDown(window, { key: 'Escape' });

        expect(storedNote('absent')).not.toHaveProperty('probability');
        expect(storedNote('stored100').probability).toBe(100);
        expect(historyLength()).toBe(0);
    });

    it('undoes a shift ramp over missing and stored values note by note', async () => {
        seedNotes(rampNotes());
        const canvas = canvasOf(mountProbabilityLane(new Set(['absent', 'stored100', 'absent-last'])));
        fireEvent.pointerDown(canvas, {
            pointerId: 1,
            shiftKey: true,
            clientX: xForBeat(4),
            clientY: yForValue(50),
        });
        release(canvas);
        const ramped = storedNotes();
        expect(ramped.every((note) => note.probability !== undefined)).toBe(true);

        await undoStep();

        expect(storedNotes()).toStrictEqual(rampNotes());

        await redoStep();

        expect(storedNotes()).toStrictEqual(ramped);
    });

    it('undoes a ramp handle drag over missing and stored values note by note', async () => {
        seedNotes(rampNotes());
        const lane = mountProbabilityLane(new Set(['absent', 'stored100', 'absent-last']));
        const leftHandle = lane.querySelector<HTMLElement>('div.rounded-full');
        if (!leftHandle) {
            throw new Error('Expected the left ramp handle');
        }
        // The handle of an unset probability sits at 100.
        fireEvent.pointerDown(leftHandle, { pointerId: 1, clientX: xForBeat(0), clientY: yForValue(100) });
        fireEvent.pointerMove(leftHandle, { pointerId: 1, clientX: xForBeat(0), clientY: yForValue(50) });
        release(leftHandle);
        const ramped = storedNotes();
        expect(ramped.every((note) => note.probability !== undefined)).toBe(true);

        await undoStep();

        expect(storedNotes()).toStrictEqual(rampNotes());

        await redoStep();

        expect(storedNotes()).toStrictEqual(ramped);
    });

    it('lets an earlier note transform restore succeed after undoing a probability drag', async () => {
        seedNotes(absentAndStored100());
        const beforeTransform = structuredClone(storedNotes());
        expect(transposeNotes('clip-1', 2)).toBe(true);
        const afterTransform = structuredClone(storedNotes());

        const canvas = canvasOf(mountProbabilityLane(new Set()));
        fireEvent.pointerDown(canvas, { pointerId: 1, clientX: xForBeat(0), clientY: yForValue(50) });
        release(canvas);
        expect(storedNote('absent').probability).toBe(50);

        await undoStep();

        expect(storedNote('absent')).not.toHaveProperty('probability');

        let status: ReturnType<typeof restoreMidiClipNotes> | undefined;
        act(() => {
            status = restoreMidiClipNotes({
                clipId: 'clip-1',
                notes: beforeTransform,
                expectedNotes: afterTransform,
            });
        });
        expect(status).toBe('written');
        expect(storedNotes()).toStrictEqual(beforeTransform);
    });
});
