import { renderHook, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { readThemeToken, type Theme } from '#/styles/testing/themeTokens';
import { applyDocumentTheme } from '#/utils/UI/applyDocumentTheme';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { RULER_HEIGHT, ROW_HEIGHT } from '../../helpers/pianoRollConstants';
import { createPianoRollPointedSignal } from '../../helpers/pianoRollPointedSignal';
import { usePianoRollRenderer } from '../usePianoRollRenderer';

const mocks = vi.hoisted(() => {
    type Track = {
        id: string;
        kind: string;
        color: string;
        clips: Array<{
            id: string;
            type: string;
            color: string;
            startBeat?: number;
            endBeat?: number;
        }>;
    };
    return {
        midiState: { notesByClipId: {} },
        trackState: { tracks: [] as Track[] },
    };
});

vi.mock('#/modules/MIDI/stores', () => ({
    midiStore: {
        get value() {
            return mocks.midiState;
        },
    },
}));

vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: {
        get value() {
            return mocks.trackState;
        },
    },
}));

type RendererDeps = Parameters<typeof usePianoRollRenderer>[0];

type PianoRollThemeTokenName =
    | '--color-piano-roll-row'
    | '--color-piano-roll-ruler'
    | '--color-piano-roll-line-beat'
    | '--color-piano-roll-silent';

const THEME_TOKEN_NAMES: readonly PianoRollThemeTokenName[] = [
    '--color-piano-roll-row',
    '--color-piano-roll-ruler',
    '--color-piano-roll-line-beat',
    '--color-piano-roll-silent',
];

const readPianoRollTokens = (theme: Theme): Record<PianoRollThemeTokenName, string> => ({
    '--color-piano-roll-row': readThemeToken(theme, '--color-piano-roll-row'),
    '--color-piano-roll-ruler': readThemeToken(theme, '--color-piano-roll-ruler'),
    '--color-piano-roll-line-beat': readThemeToken(theme, '--color-piano-roll-line-beat'),
    '--color-piano-roll-silent': readThemeToken(theme, '--color-piano-roll-silent'),
});

const darkTokens = readPianoRollTokens('dark');
const lightTokens = readPianoRollTokens('light');

const formatDeclarations = (tokens: Record<PianoRollThemeTokenName, string>): string =>
    THEME_TOKEN_NAMES.map((name) => `${name}: ${tokens[name]};`).join('\n');

const normalizeColor = (value: string | undefined): string | undefined => value?.replaceAll(/\s+/gu, '').toLowerCase();

const BEAT_W = 40;
const VIEWPORT_W = 360;
const PITCH_RAIL_W = 66;
const NOTE_AREA_HEIGHT = 128 * ROW_HEIGHT;
const CANVAS_HEIGHT = NOTE_AREA_HEIGHT + RULER_HEIGHT;
const CACHE_WIDTH = VIEWPORT_W * 2;

const scrollContainer = (scrollLeft = 0, clientWidth = VIEWPORT_W + PITCH_RAIL_W): { current: HTMLElement } => {
    const element = document.createElement('div');
    Object.defineProperty(element, 'clientWidth', { value: clientWidth, configurable: true });
    Object.defineProperty(element, 'scrollLeft', { value: scrollLeft, writable: true, configurable: true });
    return { current: element };
};

let rafQueue: FrameRequestCallback[] = [];
const cancelRaf = vi.fn();
let installedSheets: HTMLStyleElement[] = [];

const installThemeStylesheet = (): void => {
    const sheet = document.createElement('style');
    sheet.textContent = [
        `:root { ${formatDeclarations(darkTokens)} }`,
        `:root.dark { ${formatDeclarations(darkTokens)} }`,
        `:root.light { ${formatDeclarations(lightTokens)} }`,
    ].join('\n');
    document.head.append(sheet);
    installedSheets.push(sheet);
};

const runTick = (): void => {
    const callbacks = rafQueue;
    rafQueue = [];
    act(() => {
        for (const callback of callbacks) {
            callback(0);
        }
    });
};

const buildDeps = (overrides: Partial<RendererDeps> = {}): RendererDeps => ({
    canvasRef: { current: document.createElement('canvas') },
    rulerRef: { current: document.createElement('canvas') },
    pointed: createPianoRollPointedSignal(),
    scrollRef: scrollContainer(),
    notes: [],
    clipId: 'clip-1',
    trackId: 'track-1',
    beatWidth: BEAT_W,
    rowHeight: ROW_HEIGHT,
    gridSnap: 0.25,
    scaleType: 'chromatic',
    scaleRoot: 0,
    isFolded: false,
    selectedNoteIds: new Set<string>(),
    stepInput: false,
    stepBeat: 0,
    stepPitch: 60,
    showGhostNotes: false,
    drawPreviewRef: { current: null },
    rubberBandRef: { current: null },
    lassoPathRef: { current: null },
    dragPreviewRef: { current: null },
    ...overrides,
});

type PaintRecorder = {
    backgroundFills: string[];
    rulerFills: string[];
    silentRegionFills: string[];
    beatLineFills: string[];
};

const recordPaintCalls = (ctx: CanvasRenderingContext2D): PaintRecorder => {
    const recorder: PaintRecorder = {
        backgroundFills: [],
        rulerFills: [],
        silentRegionFills: [],
        beatLineFills: [],
    };

    vi.spyOn(ctx, 'fillRect').mockImplementation((x, y, width, height) => {
        const style = ctx.fillStyle;
        if (typeof style !== 'string') {
            return;
        }
        if (width === CACHE_WIDTH && height === CANVAS_HEIGHT) {
            recorder.backgroundFills.push(style);
        } else if (y === 0 && width === VIEWPORT_W && height === RULER_HEIGHT) {
            recorder.rulerFills.push(style);
        } else if (width > 1 && height === NOTE_AREA_HEIGHT) {
            recorder.silentRegionFills.push(style);
        } else if (x === BEAT_W && width === 1 && height === NOTE_AREA_HEIGHT) {
            recorder.beatLineFills.push(style);
        }
    });

    return recorder;
};

describe('usePianoRollRenderer theme repaint integration', () => {
    const ctx = document.createElement('canvas').getContext('2d')!;
    let originalDevicePixelRatio: number | undefined;

    beforeEach(() => {
        vi.clearAllMocks();
        resetResolvedTokenCache();
        rafQueue = [];
        originalDevicePixelRatio = window.devicePixelRatio;
        Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true });
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => {
            rafQueue.push(callback);
            return rafQueue.length;
        });
        vi.stubGlobal('cancelAnimationFrame', cancelRaf);
        installThemeStylesheet();
        mocks.midiState = { notesByClipId: {} };
        mocks.trackState = {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'midi',
                    color: 'oklch(0.5 0.1 200)',
                    clips: [{ id: 'clip-1', type: 'midi', color: '', startBeat: 0, endBeat: 4 }],
                },
            ],
        };
    });

    afterEach(() => {
        for (const sheet of installedSheets) {
            sheet.remove();
        }
        installedSheets = [];
        document.documentElement.className = '';
        document.documentElement.removeAttribute('style');
        if (originalDevicePixelRatio !== undefined) {
            Object.defineProperty(window, 'devicePixelRatio', {
                value: originalDevicePixelRatio,
                configurable: true,
            });
        }
        resetResolvedTokenCache();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('repaints grid background, ruler, beat lines, and silent regions when switching light -> dark -> light', async () => {
        applyDocumentTheme('light');
        const recorder = recordPaintCalls(ctx);
        const deps = buildDeps();

        renderHook(() => usePianoRollRenderer(deps));
        runTick();

        expect(recorder.backgroundFills).toHaveLength(1);
        expect(normalizeColor(recorder.backgroundFills.at(-1))).toBe(
            normalizeColor(lightTokens['--color-piano-roll-row'])
        );
        expect(normalizeColor(recorder.rulerFills.at(-1))).toBe(
            normalizeColor(lightTokens['--color-piano-roll-ruler'])
        );
        expect(normalizeColor(recorder.beatLineFills.at(-1))).toBe(
            normalizeColor(lightTokens['--color-piano-roll-line-beat'])
        );
        expect(normalizeColor(recorder.silentRegionFills.at(-1))).toBe(
            normalizeColor(lightTokens['--color-piano-roll-silent'])
        );

        act(() => {
            applyDocumentTheme('dark');
        });

        await waitFor(
            () => {
                runTick();
                expect(normalizeColor(recorder.backgroundFills.at(-1))).toBe(
                    normalizeColor(darkTokens['--color-piano-roll-row'])
                );
            },
            { timeout: 1000 }
        );

        expect(recorder.backgroundFills).toHaveLength(2);
        expect(normalizeColor(recorder.rulerFills.at(-1))).toBe(normalizeColor(darkTokens['--color-piano-roll-ruler']));
        expect(normalizeColor(recorder.beatLineFills.at(-1))).toBe(
            normalizeColor(darkTokens['--color-piano-roll-line-beat'])
        );
        expect(normalizeColor(recorder.silentRegionFills.at(-1))).toBe(
            normalizeColor(darkTokens['--color-piano-roll-silent'])
        );

        // An idle frame must not trigger another grid cache rebuild.
        runTick();
        expect(recorder.backgroundFills).toHaveLength(2);

        act(() => {
            applyDocumentTheme('light');
        });

        await waitFor(
            () => {
                runTick();
                expect(normalizeColor(recorder.backgroundFills.at(-1))).toBe(
                    normalizeColor(lightTokens['--color-piano-roll-row'])
                );
            },
            { timeout: 1000 }
        );

        expect(recorder.backgroundFills).toHaveLength(3);
        expect(normalizeColor(recorder.rulerFills.at(-1))).toBe(
            normalizeColor(lightTokens['--color-piano-roll-ruler'])
        );
        expect(normalizeColor(recorder.beatLineFills.at(-1))).toBe(
            normalizeColor(lightTokens['--color-piano-roll-line-beat'])
        );
        expect(normalizeColor(recorder.silentRegionFills.at(-1))).toBe(
            normalizeColor(lightTokens['--color-piano-roll-silent'])
        );
    });

    it('repaints the grid background when a root inline style token override changes', async () => {
        applyDocumentTheme('dark');
        const recorder = recordPaintCalls(ctx);
        const deps = buildDeps();

        renderHook(() => usePianoRollRenderer(deps));
        runTick();

        expect(recorder.backgroundFills).toHaveLength(1);
        expect(normalizeColor(recorder.backgroundFills.at(-1))).toBe(
            normalizeColor(darkTokens['--color-piano-roll-row'])
        );

        act(() => {
            document.documentElement.style.setProperty('--color-piano-roll-row', '#123456');
        });

        await waitFor(
            () => {
                runTick();
                expect(normalizeColor(recorder.backgroundFills.at(-1))).toBe('#123456');
            },
            { timeout: 1000 }
        );

        expect(recorder.backgroundFills).toHaveLength(2);
    });
});
