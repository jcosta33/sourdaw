import { afterEach, describe, expect, it } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { type MidiNote } from '../../../models/MidiNoteViewTypes';
import { drawNotePropertyLane } from '../notePropertyLaneRenderer';

const SANS_LIST = "'Made Up Sans', sans-serif";

const note: MidiNote = { id: 'note-a', pitch: 60, startBeat: 0, duration: 4, velocity: 100 };

const drawLane = (laneNotes: { note: MidiNote; clipId: string }[], ctx: CanvasRenderingContext2D): void => {
    const canvas = document.createElement('canvas');
    Object.defineProperty(canvas, 'getContext', { value: () => ctx });
    const container = document.createElement('div');
    container.getBoundingClientRect = () => ({ height: 40 }) as DOMRect;
    const scrollElement = document.createElement('div');
    Object.defineProperty(scrollElement, 'clientWidth', { value: 200 });

    drawNotePropertyLane({
        canvas,
        container,
        scrollElement,
        laneNotes,
        selectedNoteIds: new Set(),
        beatWidth: 40,
        label: 'Velocity',
        getValue: () => 100,
        colorForClip: () => '#ffffff',
    });
};

const canvasContext = (): CanvasRenderingContext2D => {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) {
        throw new Error('expected the 2d canvas stub');
    }
    return ctx;
};

describe('drawNotePropertyLane fonts', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--font-sans');
        resetResolvedTokenCache();
    });

    it('labels a bar value in the app sans font at its size weight', () => {
        document.documentElement.style.setProperty('--font-sans', SANS_LIST);
        resetResolvedTokenCache();
        const ctx = canvasContext();

        drawLane([{ note, clipId: 'clip' }], ctx);

        expect(ctx.font).toBe(`500 7px ${SANS_LIST}`);
    });

    it('draws the empty-lane hint in the app sans font at its size weight', () => {
        document.documentElement.style.setProperty('--font-sans', SANS_LIST);
        resetResolvedTokenCache();
        const ctx = canvasContext();

        drawLane([], ctx);

        expect(ctx.font).toBe(`500 10px ${SANS_LIST}`);
    });
});
