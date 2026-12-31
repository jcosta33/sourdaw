import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { type MidiNote, laneYForValue } from '../../../views/AutomationLane/notePropertyLane/notePropertyLaneModel';
import { drawNotePropertyLane } from '../notePropertyLaneRenderer';

const SANS_LIST = "'Made Up Sans', sans-serif";

const note: MidiNote = { id: 'note-a', pitch: 60, startBeat: 0, duration: 4, velocity: 100 };

const drawLane = (
    laneNotes: { note: MidiNote; clipId: string }[],
    ctx: CanvasRenderingContext2D,
    {
        height = 72,
        value = 100,
        getValue = () => value,
    }: { height?: number; value?: number; getValue?: (note: MidiNote) => number } = {}
): void => {
    const canvas = document.createElement('canvas');
    Object.defineProperty(canvas, 'getContext', { value: () => ctx });
    const container = document.createElement('div');
    container.getBoundingClientRect = () => new DOMRect(0, 0, 200, height);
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
        getValue,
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

describe('drawNotePropertyLane bars', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('keeps the cap of a note at value 0 inside the lane', () => {
        const ctx = canvasContext();
        const fillRect = vi.spyOn(ctx, 'fillRect');

        drawLane([{ note, clipId: 'clip' }], ctx, { value: 0 });

        expect(fillRect).toHaveBeenCalledWith(0.5, 70, 159, 2);
    });

    it('draws the cap of each note of a chord over every body', () => {
        const ctx = canvasContext();
        const fillRect = vi.spyOn(ctx, 'fillRect');
        const low: MidiNote = { ...note, id: 'note-low', velocity: 40 };

        drawLane(
            [
                { note: low, clipId: 'clip' },
                { note, clipId: 'clip' },
            ],
            ctx,
            { getValue: (drawn) => drawn.velocity }
        );

        const lowTop = laneYForValue(40, 72);
        const highTop = laneYForValue(100, 72);
        const calls = fillRect.mock.calls.map((call) => call.join(' '));
        const highBody = calls.indexOf([0.5, highTop, 159, 72 - highTop].join(' '));
        expect(highBody).toBeGreaterThan(-1);
        expect(calls.indexOf([0.5, lowTop, 159, 2].join(' '))).toBeGreaterThan(highBody);
        expect(calls.indexOf([0.5, highTop, 159, 2].join(' '))).toBeGreaterThan(highBody);
    });
});

describe('drawNotePropertyLane fonts', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--font-sans');
        resetResolvedTokenCache();
        vi.restoreAllMocks();
    });

    it('labels a bar value in the app sans font at its size weight', () => {
        document.documentElement.style.setProperty('--font-sans', SANS_LIST);
        resetResolvedTokenCache();
        const ctx = canvasContext();

        drawLane([{ note, clipId: 'clip' }], ctx);

        expect(ctx.font).toBe(`500 11px ${SANS_LIST}`);
    });

    it('rounds a fractional value before showing it', () => {
        const ctx = canvasContext();
        const fillText = vi.spyOn(ctx, 'fillText');

        drawLane([{ note, clipId: 'clip' }], ctx, { value: 63.6 });

        expect(fillText.mock.calls.map(([text]) => text)).toEqual(['6', '4']);
    });

    it('shows no number on a lane under 60px', () => {
        const ctx = canvasContext();
        const fillText = vi.spyOn(ctx, 'fillText');

        drawLane([{ note, clipId: 'clip' }], ctx, { height: 47 });

        expect(fillText).not.toHaveBeenCalled();
    });

    it('draws the bar value digit by digit so its digits are tabular', () => {
        const ctx = canvasContext();
        const fillText = vi.spyOn(ctx, 'fillText');

        drawLane([{ note, clipId: 'clip' }], ctx);

        // The value is 100: three digit glyphs, each centred in a tabular advance.
        expect(fillText.mock.calls.map(([text]) => text)).toEqual(['1', '0', '0']);
    });

    it('draws the empty-lane hint in the app sans font at its size weight', () => {
        document.documentElement.style.setProperty('--font-sans', SANS_LIST);
        resetResolvedTokenCache();
        const ctx = canvasContext();

        drawLane([], ctx);

        expect(ctx.font).toBe(`500 11px ${SANS_LIST}`);
    });
});
