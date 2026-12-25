import { renderHook, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { readThemeToken, type Theme } from '#/styles/testing/themeTokens';
import { applyDocumentTheme } from '#/utils/UI/applyDocumentTheme';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { RULER_HEIGHT, ROW_HEIGHT } from '../../helpers/pianoRollConstants';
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
    | '--color-bg-overlay'
    | '--color-bg-panel'
    | '--color-piano-roll-grid-beat'
    | '--color-piano-roll-grid-subdivision'
    | '--color-piano-roll-grid-row'
    | '--color-piano-roll-grid-c-row'
    | '--color-piano-roll-grid-bar'
    | '--color-piano-roll-grid-black-key'
    | '--color-bg-tray'
    | '--color-accent-amber';

const THEME_TOKEN_NAMES: readonly PianoRollThemeTokenName[] = [
    '--color-bg-overlay',
    '--color-bg-panel',
    '--color-piano-roll-grid-beat',
    '--color-piano-roll-grid-subdivision',
    '--color-piano-roll-grid-row',
    '--color-piano-roll-grid-c-row',
    '--color-piano-roll-grid-bar',
    '--color-piano-roll-grid-black-key',
    '--color-bg-tray',
    '--color-accent-amber',
];

const readPianoRollTokens = (theme: Theme): Record<PianoRollThemeTokenName, string> => ({
    '--color-bg-overlay': readThemeToken(theme, '--color-bg-overlay'),
    '--color-bg-panel': readThemeToken(theme, '--color-bg-panel'),
    '--color-piano-roll-grid-beat': readThemeToken(theme, '--color-piano-roll-grid-beat'),
    '--color-piano-roll-grid-subdivision': readThemeToken(theme, '--color-piano-roll-grid-subdivision'),
    '--color-piano-roll-grid-row': readThemeToken(theme, '--color-piano-roll-grid-row'),
    '--color-piano-roll-grid-c-row': readThemeToken(theme, '--color-piano-roll-grid-c-row'),
    '--color-piano-roll-grid-bar': readThemeToken(theme, '--color-piano-roll-grid-bar'),
    '--color-piano-roll-grid-black-key': readThemeToken(theme, '--color-piano-roll-grid-black-key'),
    '--color-bg-tray': readThemeToken(theme, '--color-bg-tray'),
    '--color-accent-amber': readThemeToken(theme, '--color-accent-amber'),
});

const darkTokens = readPianoRollTokens('dark');
const lightTokens = readPianoRollTokens('light');

const formatDeclarations = (tokens: Record<PianoRollThemeTokenName, string>): string =>
    THEME_TOKEN_NAMES.map((name) => `${name}: ${tokens[name]};`).join('\n');

const normalizeColor = (value: string | undefined): string | undefined => value?.replaceAll(/\s+/gu, '').toLowerCase();

const BEAT_W = 40;
const VIEWPORT_W = 360;
const PITCH_RAIL_W = 40;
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

class OffscreenCanvasStub {
    width: number;
    height: number;

    constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
    }

    getContext(): CanvasRenderingContext2D | null {
        return document.createElement('canvas').getContext('2d');
    }
}

const buildDeps = (overrides: Partial<RendererDeps> = {}): RendererDeps => ({
    canvasRef: { current: document.createElement('canvas') },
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
    beatLineStrokes: string[];
};

const recordPaintCalls = (ctx: CanvasRenderingContext2D): PaintRecorder => {
    const recorder: PaintRecorder = {
        backgroundFills: [],
        rulerFills: [],
        silentRegionFills: [],
        beatLineStrokes: [],
    };
    let path: Array<[number, number]> = [];

    vi.spyOn(ctx, 'beginPath').mockImplementation(() => {
        path = [];
    });
    vi.spyOn(ctx, 'moveTo').mockImplementation((x, y) => {
        path = [[x, y]];
    });
    vi.spyOn(ctx, 'lineTo').mockImplementation((x, y) => {
        path.push([x, y]);
    });
    vi.spyOn(ctx, 'stroke').mockImplementation(() => {
        const from = path[0];
        const to = path[1];
        const style = ctx.strokeStyle;
        if (
            from !== undefined &&
            to !== undefined &&
            typeof style === 'string' &&
            from[0] === to[0] &&
            from[0] === BEAT_W &&
            from[1] === 0 &&
            to[1] === NOTE_AREA_HEIGHT
        ) {
            recorder.beatLineStrokes.push(style);
        }
    });
    vi.spyOn(ctx, 'fillRect').mockImplementation((_x, y, width, height) => {
        const style = ctx.fillStyle;
        if (typeof style !== 'string') {
            return;
        }
        if (width === CACHE_WIDTH && height === CANVAS_HEIGHT) {
            recorder.backgroundFills.push(style);
        } else if (y === 0 && height === RULER_HEIGHT) {
            recorder.rulerFills.push(style);
        } else if (width > 1 && height === NOTE_AREA_HEIGHT) {
            recorder.silentRegionFills.push(style);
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
        vi.stubGlobal('OffscreenCanvas', OffscreenCanvasStub);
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
        expect(normalizeColor(recorder.backgroundFills.at(-1))).toBe(normalizeColor(lightTokens['--color-bg-overlay']));
        expect(normalizeColor(recorder.rulerFills.at(-1))).toBe(normalizeColor(lightTokens['--color-bg-panel']));
        expect(normalizeColor(recorder.beatLineStrokes.at(-1))).toBe(
            normalizeColor(lightTokens['--color-piano-roll-grid-beat'])
        );
        expect(normalizeColor(recorder.silentRegionFills.at(-1))).toBe(normalizeColor(lightTokens['--color-bg-tray']));

        act(() => {
            applyDocumentTheme('dark');
        });

        await waitFor(
            () => {
                runTick();
                expect(normalizeColor(recorder.backgroundFills.at(-1))).toBe(
                    normalizeColor(darkTokens['--color-bg-overlay'])
                );
            },
            { timeout: 1000 }
        );

        expect(recorder.backgroundFills).toHaveLength(2);
        expect(normalizeColor(recorder.rulerFills.at(-1))).toBe(normalizeColor(darkTokens['--color-bg-panel']));
        expect(normalizeColor(recorder.beatLineStrokes.at(-1))).toBe(
            normalizeColor(darkTokens['--color-piano-roll-grid-beat'])
        );
        expect(normalizeColor(recorder.silentRegionFills.at(-1))).toBe(normalizeColor(darkTokens['--color-bg-tray']));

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
                    normalizeColor(lightTokens['--color-bg-overlay'])
                );
            },
            { timeout: 1000 }
        );

        expect(recorder.backgroundFills).toHaveLength(3);
        expect(normalizeColor(recorder.rulerFills.at(-1))).toBe(normalizeColor(lightTokens['--color-bg-panel']));
        expect(normalizeColor(recorder.beatLineStrokes.at(-1))).toBe(
            normalizeColor(lightTokens['--color-piano-roll-grid-beat'])
        );
        expect(normalizeColor(recorder.silentRegionFills.at(-1))).toBe(normalizeColor(lightTokens['--color-bg-tray']));
    });

    it('repaints the grid background when a root inline style token override changes', async () => {
        applyDocumentTheme('dark');
        const recorder = recordPaintCalls(ctx);
        const deps = buildDeps();

        renderHook(() => usePianoRollRenderer(deps));
        runTick();

        expect(recorder.backgroundFills).toHaveLength(1);
        expect(normalizeColor(recorder.backgroundFills.at(-1))).toBe(normalizeColor(darkTokens['--color-bg-overlay']));

        act(() => {
            document.documentElement.style.setProperty('--color-bg-overlay', '#123456');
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
