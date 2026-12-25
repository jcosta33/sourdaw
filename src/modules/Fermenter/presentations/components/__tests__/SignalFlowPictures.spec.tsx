/**
 * The small pictures in the Signal Flow cells: which cells have one, what an off stage's shows, and that nothing
 * is drawn again while its values stay as they are.
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { DEFAULT_PATCH, type FermenterPatch } from '../../../models/FermenterPatch';
import { drawEffectPicture, type EffectPictureShapes } from '../../renderers/drawEffectPicture';
import { drawFilterCurve } from '../../renderers/drawFilterCurve';
import { drawOscillatorLines } from '../../renderers/drawOscillatorLines';
import { SignalFlowView } from '../SignalFlowView';

vi.mock('../../renderers/drawEffectPicture', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../renderers/drawEffectPicture')>();
    return { ...actual, drawEffectPicture: vi.fn() };
});
vi.mock('../../renderers/drawFilterCurve', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../renderers/drawFilterCurve')>();
    return { ...actual, drawFilterCurve: vi.fn() };
});
vi.mock('../../renderers/drawOscillatorLines', () => ({ drawOscillatorLines: vi.fn() }));

class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
}

class IntersectionObserverStub {
    constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe(): void {
        this.callback([{ isIntersecting: true }]);
    }
    disconnect(): void {}
}

function nextFrame(): void {
    act(() => {
        vi.advanceTimersByTime(16);
    });
}

function view(overrides: Partial<FermenterPatch> = {}) {
    return <SignalFlowView patch={{ ...DEFAULT_PATCH, ...overrides }} onOpen={vi.fn()} />;
}

function renderFlow(overrides: Partial<FermenterPatch> = {}) {
    const rendered = render(view(overrides));
    nextFrame();
    return rendered;
}

function forgetDrawings(): void {
    vi.mocked(drawEffectPicture).mockClear();
    vi.mocked(drawFilterCurve).mockClear();
    vi.mocked(drawOscillatorLines).mockClear();
}

/** The canvas of the stage, or nothing where the stage has no picture. */
const canvasOf = (stage: string): HTMLCanvasElement | null =>
    screen.getByRole('button', { name: new RegExp(`^${stage},`, 'u') }).querySelector('canvas');

/** What was last drawn on the stage's own canvas by the effect renderer. */
function shapesOf(stage: string): EffectPictureShapes {
    const context = canvasOf(stage)?.getContext('2d');
    const call = vi.mocked(drawEffectPicture).mock.calls.findLast(([drawnOn]) => drawnOn === context);
    if (!call) {
        throw new Error(`nothing was drawn for ${stage}`);
    }
    return call[1];
}

beforeEach(() => {
    vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(170);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(90);
    // The suite's stand-in context is one object for every canvas. A copy for each tells which cell was drawn.
    const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();
    const createContext = HTMLCanvasElement.prototype.getContext;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
        const known = contexts.get(this);
        if (known) {
            return known;
        }
        const shared = createContext.call(this, '2d');
        if (!shared) {
            return null;
        }
        const own = { ...shared };
        contexts.set(this, own);
        return own;
    });
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    vi.stubGlobal('IntersectionObserver', IntersectionObserverStub);
    vi.stubGlobal('matchMedia', (query: string) => ({
        media: query,
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
    }));
    resetResolvedTokenCache();
    forgetDrawings();
});

afterEach(() => {
    cleanup();
    resetResolvedTokenCache();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('Signal Flow pictures', () => {
    it('draws one picture in each cell that has one, and none for Reverb and Output', () => {
        renderFlow();

        expect(drawOscillatorLines).toHaveBeenCalledTimes(1);
        expect(drawFilterCurve).toHaveBeenCalledTimes(1);
        // Warp, voice, distortion, compressor, delay, chorus, phaser and EQ.
        expect(drawEffectPicture).toHaveBeenCalledTimes(8);
        expect(canvasOf('Reverb')).toBeNull();
        expect(canvasOf('Output')).toBeNull();
    });

    it('draws nothing again while the values stay as they are', () => {
        const { rerender } = renderFlow();
        forgetDrawings();

        rerender(view());
        nextFrame();
        // A value no picture shows.
        rerender(view({ masterGain: 0.5 }));
        nextFrame();

        expect(drawOscillatorLines).not.toHaveBeenCalled();
        expect(drawFilterCurve).not.toHaveBeenCalled();
        expect(drawEffectPicture).not.toHaveBeenCalled();
    });

    it('draws only the picture whose own values changed', () => {
        const { rerender } = renderFlow({ delayMix: 0.5 });
        forgetDrawings();

        rerender(view({ delayMix: 0.5, delayTime: 500 }));
        nextFrame();

        expect(drawEffectPicture).toHaveBeenCalledTimes(1);
        expect(vi.mocked(drawEffectPicture).mock.calls[0]?.[0]).toBe(canvasOf('Delay')?.getContext('2d'));
        expect(drawOscillatorLines).not.toHaveBeenCalled();
        expect(drawFilterCurve).not.toHaveBeenCalled();
    });

    it.each([
        ['Voice', 1 / 6, 5 / 6],
        ['Distortion', 1 / 6, 5 / 6],
        ['Compressor', 0, 1],
        ['Delay', 0, 0],
        ['Chorus', 0.5, 0.5],
        ['EQ', 0.5, 0.5],
    ])('shows the signal passing %s unchanged while it is off', (name, from, to) => {
        renderFlow();

        expect(shapesOf(name)).toEqual({
            grid: { across: [], up: [] },
            lines: [
                {
                    points: [
                        { x: 0, y: from },
                        { x: 1, y: to },
                    ],
                    reference: true,
                },
            ],
            pulses: [],
            dot: null,
            quiet: false,
        });
    });

    it('shows an effect that is on with its own line, without grid or handles', () => {
        renderFlow({ eqMidGain: 6 });

        const shapes = shapesOf('EQ');
        expect(shapes.grid).toEqual({ across: [], up: [] });
        expect(shapes).not.toHaveProperty('handles');
        expect(shapes.lines.some((line) => !line.reference)).toBe(true);
    });

    it.each([
        ['off', 0, true],
        ['on', 0.5, false],
    ])('draws the wave as it leaves a warp that is %s', (_case, warpAmount, reference) => {
        renderFlow({ warpMode: 1, warpAmount });

        const [line, ...rest] = shapesOf('Warp').lines;
        expect(rest).toEqual([]);
        expect(line?.reference).toBe(reference);
        expect(line?.points.length).toBeGreaterThan(2);
    });

    it('draws no oscillator or warp picture for an engine that only its output shows', () => {
        renderFlow({ oscEngine: 6 });

        expect(canvasOf('Oscillator')).toBeNull();
        expect(canvasOf('Warp')).toBeNull();
        expect(drawOscillatorLines).not.toHaveBeenCalled();
        expect(canvasOf('Filter')).not.toBeNull();
    });
});
