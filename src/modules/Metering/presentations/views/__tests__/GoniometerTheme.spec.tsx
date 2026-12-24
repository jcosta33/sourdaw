/**
 * The goniometer trail follows the document theme.
 *
 * The trail is an offscreen canvas that keeps points drawn in the colour they had
 * when they were plotted. A theme switch must not leave dark-theme points in the
 * trail that the light frame then composites, so the next frame has to come from a
 * trail that holds only light-theme points.
 */
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readThemeToken, type Theme } from '#/styles/testing/themeTokens';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { Goniometer } from '../Goniometer';

const getMasterStereoAnalysers = vi.fn();

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getMasterStereoAnalysers: (...args: unknown[]) => getMasterStereoAnalysers(...args),
}));

const SCREEN_TOKENS = [
    '--color-screen',
    '--color-screen-grid',
    '--color-screen-grid-strong',
    '--color-screen-label',
    '--color-screen-trace-stereo',
];

type FillRect = { fillStyle: string; width: number };
type Recorder = { fillRects: FillRect[]; drawImageSources: HTMLCanvasElement[]; fillStyle: string };

/** One recording 2D context per canvas element, so each trail can be told apart from the visible canvas. */
const recorders = new WeakMap<HTMLCanvasElement, Recorder>();
const trailCanvases: HTMLCanvasElement[] = [];

const recorderFor = (canvas: HTMLCanvasElement): Recorder => {
    const existing = recorders.get(canvas);
    if (existing) {
        return existing;
    }
    const recorder: Recorder = { fillRects: [], drawImageSources: [], fillStyle: '' };
    recorders.set(canvas, recorder);
    return recorder;
};

const createContext = (canvas: HTMLCanvasElement) => {
    const recorder = recorderFor(canvas);
    return {
        get fillStyle(): string {
            return recorder.fillStyle;
        },
        set fillStyle(value: string) {
            recorder.fillStyle = value;
        },
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
        lineWidth: 1,
        strokeStyle: '',
        font: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        fillRect: (_x: number, _y: number, width: number) => {
            recorder.fillRects.push({ fillStyle: recorder.fillStyle, width });
        },
        drawImage: (source: HTMLCanvasElement) => {
            recorder.drawImageSources.push(source);
        },
        beginPath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        arc: () => {},
        stroke: () => {},
        fillText: () => {},
        setTransform: () => {},
    };
};

/** Sets the screen tokens and the theme class the way the theme switch does. */
const applyTheme = (theme: Theme): void => {
    const root = document.documentElement;
    root.classList.remove('dark', 'light');
    root.classList.add(theme);
    for (const name of SCREEN_TOKENS) {
        root.style.setProperty(name, readThemeToken(theme, name));
    }
};

/** Points the trail drew in one colour: the 1.5 px dots, not the fade wash or the labels. */
const pointsIn = (recorder: Recorder, colour: string): number =>
    recorder.fillRects.filter((rect) => rect.width === 1.5 && rect.fillStyle === colour).length;

describe('Goniometer theme', () => {
    /** Pending frame callbacks by id, so a cancelled frame (from a torn-down effect) never runs. */
    let pendingFrames: Map<number, FrameRequestCallback>;
    let nextFrameId: number;

    beforeEach(() => {
        vi.clearAllMocks();
        trailCanvases.length = 0;
        pendingFrames = new Map();
        nextFrameId = 1;
        // The first canvas the component creates is the visible one; every later one is a trail.
        HTMLCanvasElement.prototype.getContext = function getContext(this: HTMLCanvasElement) {
            if (this.isConnected === false && !trailCanvases.includes(this)) {
                trailCanvases.push(this);
            }
            return createContext(this);
        } as unknown as typeof HTMLCanvasElement.prototype.getContext;
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            const id = nextFrameId++;
            pendingFrames.set(id, callback);
            return id;
        });
        vi.stubGlobal('cancelAnimationFrame', (id: number) => {
            pendingFrames.delete(id);
        });
        // One sample: L=0.6, R=0.2 lands on a single point every frame.
        getMasterStereoAnalysers.mockReturnValue({
            left: { fftSize: 1, getFloatTimeDomainData: (buffer: Float32Array) => buffer.set([0.6]) },
            right: { fftSize: 1, getFloatTimeDomainData: (buffer: Float32Array) => buffer.set([0.2]) },
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        document.documentElement.className = '';
        document.documentElement.removeAttribute('style');
        resetResolvedTokenCache();
    });

    it('starts a fresh trail in the light stereo colour after a switch while mounted', async () => {
        applyTheme('dark');
        resetResolvedTokenCache();
        const { container, unmount } = render(<Goniometer size={120} />);
        const visible = container.querySelector('canvas')!;
        const darkStereo = readThemeToken('dark', '--color-screen-trace-stereo');
        const lightStereo = readThemeToken('light', '--color-screen-trace-stereo');

        // The first frame plots into the trail that is blitted onto the visible canvas.
        const firstTrail = trailCanvases.at(-1)!;
        expect(pointsIn(recorderFor(firstTrail), darkStereo)).toBeGreaterThan(0);

        act(() => {
            applyTheme('light');
        });
        await waitFor(() => {
            expect(trailCanvases.length).toBeGreaterThan(1);
        });

        // Run the one pending frame so the blit comes from whichever trail the component now holds.
        const [pendingId, pendingFrame] = [...pendingFrames.entries()].at(-1)!;
        pendingFrames.delete(pendingId);
        pendingFrame(0);
        const blitted = recorderFor(visible).drawImageSources.at(-1)!;
        const blittedRecorder = recorderFor(blitted);

        expect(blitted).not.toBe(firstTrail);
        expect(pointsIn(blittedRecorder, darkStereo)).toBe(0);
        expect(pointsIn(blittedRecorder, lightStereo)).toBeGreaterThan(0);
        expect(container.querySelector('canvas')).toBe(visible);
        unmount();
    });
});
