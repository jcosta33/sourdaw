import { type ReactElement, useRef } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { useStore } from '#/infra/store/useStore';
import { clearUndoHistory } from '#/modules/Command/useCases';
import {
    defaultPianoRollGridState,
    defaultStepRecordState,
    midiStore,
    pianoRollGridStore,
    stepRecordStore,
} from '#/modules/MIDI/stores';
import { getNotesForClip, setPianoRollGridSnap, setStepRecordBeat } from '#/modules/MIDI/useCases';

import { ROW_HEIGHT } from '../../helpers/pianoRollConstants';
import { createPianoRollPointedSignal } from '../../helpers/pianoRollPointedSignal';
import { usePianoRollInteractions } from '../usePianoRollInteractions';

const ROW = 16;
const RULER = 18;
const BEAT_W = 40;
const CLICKED_PITCH = 64;

const yForPitch = (pitch: number): number => RULER + (127 - pitch) * ROW + 8;

/** Feeds the hook from the live stores, as the piano roll view does. */
const Harness = (): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const midi = useStore(midiStore);
    const stepRecord = useStore(stepRecordStore);
    const { gridSnap } = useStore(pianoRollGridStore);
    const handlers = usePianoRollInteractions({
        canvasRef,
        scrollRef: { current: null },
        pointed: createPianoRollPointedSignal(),
        clipId: 'clip-1',
        trackId: 'track-1',
        notes: midi.notesByClipId['clip-1'] ?? [],
        beatWidth: BEAT_W,
        rowHeight: ROW_HEIGHT,
        gridSnap,
        scaleType: 'chromatic',
        scaleRoot: 0,
        isFolded: false,
        stepInput: stepRecord.active,
        stepBeat: stepRecord.currentBeat,
        setStepBeat: setStepRecordBeat,
        chordMode: false,
        chordType: 'major',
        paintMode: false,
        lassoMode: false,
        selectedNoteIds: new Set<string>(),
        setSelectedNoteIds: vi.fn(),
        setZoom: vi.fn(),
        draw: vi.fn(),
        constrainToScale: false,
        notePreviewEnabled: false,
        drawPreviewRef: { current: null },
        rubberBandRef: { current: null },
        lassoPathRef: { current: null },
        dragPreviewRef: { current: null },
    });
    return (
        <canvas
            ref={canvasRef}
            aria-label="piano-roll-test-surface"
            tabIndex={0}
            onMouseDown={handlers.handleMouseDown}
            onMouseUp={handlers.handleMouseUp}
            onKeyDown={handlers.handleKeyDown}
        />
    );
};

describe('piano-roll step input shares one step length between mouse and keyboard (issue #8792)', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        clearUndoHistory();
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        stepRecordStore.set({ ...defaultStepRecordState, active: true, clipId: 'clip-1', activeNotes: new Set() });
    });

    afterEach(() => {
        clearUndoHistory();
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        stepRecordStore.set(defaultStepRecordState);
        pianoRollGridStore.set(defaultPianoRollGridState);
    });

    it.each([0.5, 0.125, 1])('rests exactly one Snap of %s beats after a mouse note', (gridSnap) => {
        setPianoRollGridSnap(gridSnap);
        render(<Harness />);
        const canvas = screen.getByLabelText('piano-roll-test-surface');

        fireEvent.mouseDown(canvas, { clientX: 0, clientY: yForPitch(CLICKED_PITCH) });
        fireEvent.mouseUp(canvas, { clientX: 0, clientY: yForPitch(CLICKED_PITCH) });
        fireEvent.keyDown(canvas, { key: 'ArrowRight' });
        fireEvent.keyDown(canvas, { key: ' ', ctrlKey: true });

        expect(getNotesForClip('clip-1')).toMatchObject([
            { pitch: CLICKED_PITCH, startBeat: 0, duration: gridSnap },
            { startBeat: 2 * gridSnap, duration: gridSnap },
        ]);
        expect(stepRecordStore.value?.currentBeat).toBe(3 * gridSnap);
    });
});
