import { renderHook, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { readStylesheet } from '#/styles/testing/readStylesheet';
import { resolveToken } from '#/utils/UI/resolveToken';

import { ROW_HEIGHT, getPianoRollRowTop } from '../../helpers/pianoRollConstants';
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
            midiOffsetBeats?: number;
            loopEnabled?: boolean;
            loopLength?: number;
            loopOriginBeat?: number;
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

vi.mock('#/utils/UI/resolveToken', () => ({
    resolveToken: vi.fn((_token: string, fallback: string) => fallback),
}));

type RendererDeps = Parameters<typeof usePianoRollRenderer>[0];

type PianoRollTestTokenName =
    | '--color-piano-roll-row'
    | '--color-piano-roll-row-shaded'
    | '--color-piano-roll-line-row'
    | '--color-piano-roll-line-snap'
    | '--color-piano-roll-line-beat'
    | '--color-piano-roll-line-bar';

const tokenSource = readStylesheet('src/styles/tokens.css');
const uncommentedTokenSource = tokenSource.replaceAll(/\/\*[\s\S]*?\*\//gu, '');

const readTokenDeclarations = (blockPattern: RegExp): Record<string, string> => {
    const declarations: Record<string, string> = {};
    for (const block of uncommentedTokenSource.matchAll(blockPattern)) {
        for (const match of (block[1] ?? '').matchAll(/^\s*(--[\w-]+)\s*:\s*([^;]+);/gm)) {
            const name = match[1];
            const value = match[2];
            if (name === undefined || value === undefined) {
                throw new Error('Expected a complete design token declaration');
            }
            declarations[name] = value.trim();
        }
    }
    return declarations;
};

const darkTokenDeclarations = readTokenDeclarations(/^@theme\s*\{([^}]*)\}/gmu);
const lightTokenDeclarations = readTokenDeclarations(/^:root\.light\s*\{([^}]*)\}/gmu);

const resolveDeclaredToken = (declarations: Record<string, string>, name: string): string => {
    let value = declarations[name] ?? darkTokenDeclarations[name];
    while (value !== undefined) {
        const alias = /^var\(\s*(--[\w-]+)\s*\)$/.exec(value.trim())?.[1];
        if (alias === undefined) {
            return value.trim();
        }
        value = declarations[alias] ?? darkTokenDeclarations[alias];
    }
    throw new Error(`Token ${name} is not declared in src/styles/tokens.css`);
};

const readPianoRollTestTokens = (declarations: Record<string, string>): Record<PianoRollTestTokenName, string> => ({
    '--color-piano-roll-row': resolveDeclaredToken(declarations, '--color-piano-roll-row'),
    '--color-piano-roll-row-shaded': resolveDeclaredToken(declarations, '--color-piano-roll-row-shaded'),
    '--color-piano-roll-line-row': resolveDeclaredToken(declarations, '--color-piano-roll-line-row'),
    '--color-piano-roll-line-snap': resolveDeclaredToken(declarations, '--color-piano-roll-line-snap'),
    '--color-piano-roll-line-beat': resolveDeclaredToken(declarations, '--color-piano-roll-line-beat'),
    '--color-piano-roll-line-bar': resolveDeclaredToken(declarations, '--color-piano-roll-line-bar'),
});

const lightPianoRollTestTokens = readPianoRollTestTokens(lightTokenDeclarations);
const darkPianoRollTestTokens = readPianoRollTestTokens(darkTokenDeclarations);
const isPianoRollTestToken = (token: string): token is PianoRollTestTokenName => token in lightPianoRollTestTokens;

const parseColor = (value: string | undefined): { rgb: [number, number, number]; alpha: number } => {
    const hex = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(value ?? '');
    if (hex !== null) {
        return {
            rgb: [Number.parseInt(hex[1]!, 16), Number.parseInt(hex[2]!, 16), Number.parseInt(hex[3]!, 16)],
            alpha: 1,
        };
    }
    const match = /^rgba?\(\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\s*\)$/.exec(value ?? '');
    if (match === null) {
        throw new Error(`Expected a hex/rgb/rgba grid colour, got ${String(value)}`);
    }
    return {
        rgb: [Number(match[1]), Number(match[2]), Number(match[3])],
        alpha: match[4] === undefined ? 1 : Number(match[4]),
    };
};

const luminance = (rgb: [number, number, number]): number => {
    const channel = (value: number): number => {
        const normalized = value / 255;
        return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
};

// WCAG contrast after compositing a drawn token's alpha onto a row colour. This
// is a token-composite oracle, not a measurement of painted pixels.
const tokenCompositeContrast = (style: string | undefined, under: string): number => {
    const background = parseColor(under).rgb;
    const { rgb, alpha } = parseColor(style);
    const composited = rgb.map((value, index) => Math.round(alpha * value + (1 - alpha) * background[index]!)) as [
        number,
        number,
        number,
    ];
    const lighter = Math.max(luminance(composited), luminance(background));
    const darker = Math.min(luminance(composited), luminance(background));
    return (lighter + 0.05) / (darker + 0.05);
};

// chromatic + unfolded → 128 rows, pitches 127..0 top-to-bottom.
// The canvas covers the viewport, so its width comes from the scroll
// container: clientWidth 426 - PITCH_RAIL_WIDTH(66) = 360 visible pixels.
// height = 128 * 16 + RULER(18) = 2066. At scrollLeft 0 the drawn slice starts
// at beat 0, so a note is painted at x = startBeat * 10 + 0.5 and
// y = (127 - pitch) * 16 + 0.5.
const BEAT_W = 10;
const VIEWPORT_W = 360;
const PITCH_RAIL_W = 66;
const CONTENT_H = 2066;

const rowY = (pitch: number): number => (127 - pitch) * 16;

/**
 * Stand-in for the `overflow-auto` scroll container. Only `clientWidth` and
 * `scrollLeft` are read, and they are exactly what decides which slice of the
 * arrangement the canvas covers — a test that leaves them at jsdom's zeroes
 * would be asserting against a viewport that does not exist.
 */
const scrollContainer = (scrollLeft = 0, clientWidth = VIEWPORT_W + PITCH_RAIL_W): { current: HTMLElement } => {
    const element = document.createElement('div');
    Object.defineProperty(element, 'clientWidth', { value: clientWidth, configurable: true });
    Object.defineProperty(element, 'scrollLeft', { value: scrollLeft, writable: true, configurable: true });
    return { current: element };
};

// rAF under manual control: the renderer re-queues a tick per frame.
let rafQueue: FrameRequestCallback[] = [];
const cancelRaf = vi.fn();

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
    gridSnap: 1,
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

describe('usePianoRollRenderer', () => {
    // The shared 2d-context stub — same object for every canvas, so the grid
    // canvas and the main canvas record into it alike.
    const ctx = document.createElement('canvas').getContext('2d')!;

    beforeEach(() => {
        vi.clearAllMocks();
        rafQueue = [];
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => {
            rafQueue.push(callback);
            return rafQueue.length;
        });
        vi.stubGlobal('cancelAnimationFrame', cancelRaf);
        mocks.midiState = { notesByClipId: {} };
        mocks.trackState = { tracks: [] };
    });

    afterEach(() => {
        vi.mocked(resolveToken).mockImplementation((_token, fallback) => fallback);
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('sizes the canvas backing store to the viewport on the first tick', () => {
        const deps = buildDeps();
        renderHook(() => usePianoRollRenderer(deps));

        runTick();

        const canvas = deps.canvasRef.current!;
        expect(canvas.width).toBe(VIEWPORT_W);
        expect(canvas.height).toBe(CONTENT_H);
        expect(canvas.style.width).toBe(`${VIEWPORT_W}px`);
        expect(canvas.style.height).toBe('');
    });

    const captureDrawnGrid = () => {
        type Fill = { x: number; y: number; width: number; height: number; style: string };
        const fills: Fill[] = [];
        vi.spyOn(ctx, 'fillRect').mockImplementation((x, y, width, height) => {
            const style = ctx.fillStyle;
            if (typeof style === 'string') {
                fills.push({ x, y, width, height, style });
            }
        });

        // At 48px a beat the snap lines of a quarter beat are 12px apart, so all of them are drawn.
        const deps = buildDeps({ beatWidth: 48, gridSnap: 0.25 });
        renderHook(() => usePianoRollRenderer(deps));
        runTick();

        const noteAreaHeight = 128 * ROW_HEIGHT;
        const cacheFill = (y: number, height: number): string | undefined =>
            fills.find((fill) => fill.width === VIEWPORT_W * 2 && fill.height === height && fill.y === y)?.style;
        return {
            lineAtX: (x: number): string | undefined =>
                fills.find((fill) => fill.x === x && fill.y === 0 && fill.width === 1 && fill.height === noteAreaHeight)
                    ?.style,
            /** The 1px line along the bottom of the row that ends at `bottom`. */
            rowLineAt: (bottom: number): string | undefined => cacheFill(bottom - 1, 1),
            rowFillAt: (top: number): string | undefined => cacheFill(top, ROW_HEIGHT),
        };
    };

    it('gives light piano-roll grid ink enough token-composite contrast to distinguish subdivisions, beats and pitch rows', () => {
        vi.mocked(resolveToken).mockImplementation((token, fallback) =>
            isPianoRollTestToken(token) ? lightPianoRollTestTokens[token] : fallback
        );
        const drawn = captureDrawnGrid();

        const snapStyle = drawn.lineAtX(12);
        const beatStyle = drawn.lineAtX(48);
        const barStyle = drawn.lineAtX(192);
        const rowStyle = drawn.rowLineAt(16);

        const plainRow = lightPianoRollTestTokens['--color-piano-roll-row'];
        const shadedRow = lightPianoRollTestTokens['--color-piano-roll-row-shaded'];

        for (const row of [plainRow, shadedRow]) {
            const snapContrast = tokenCompositeContrast(snapStyle, row);
            const rowContrast = tokenCompositeContrast(rowStyle, row);
            const beatContrast = tokenCompositeContrast(beatStyle, row);
            const barContrast = tokenCompositeContrast(barStyle, row);
            expect(snapContrast).toBeGreaterThanOrEqual(1.25);
            expect(rowContrast).toBeGreaterThanOrEqual(1.32);
            expect(beatContrast).toBeGreaterThanOrEqual(1.65);
            expect(barContrast).toBeGreaterThanOrEqual(2.55);
            expect(rowContrast).toBeGreaterThan(snapContrast);
            expect(beatContrast).toBeGreaterThan(rowContrast);
            expect(barContrast).toBeGreaterThan(beatContrast);
        }
        // Pitch 126 (F#) is the first black-key row (row 1 -> y 16); pitch 125 (F)
        // is a white-key row (row 2 -> y 32) and must have no row fill.
        expect(drawn.rowFillAt(16)).toBe(shadedRow);
        expect(tokenCompositeContrast(drawn.rowFillAt(16), plainRow)).toBeGreaterThan(1.08);
        expect(drawn.rowFillAt(32)).toBeUndefined();
    });

    it('draws dark piano-roll grid ink stronger from snap to row to beat to bar on both row colours', () => {
        vi.mocked(resolveToken).mockImplementation((token, fallback) =>
            isPianoRollTestToken(token) ? darkPianoRollTestTokens[token] : fallback
        );
        const drawn = captureDrawnGrid();

        const snapStyle = drawn.lineAtX(12);
        const beatStyle = drawn.lineAtX(48);
        const barStyle = drawn.lineAtX(192);
        const rowStyle = drawn.rowLineAt(16);

        const plainRow = darkPianoRollTestTokens['--color-piano-roll-row'];
        const shadedRow = darkPianoRollTestTokens['--color-piano-roll-row-shaded'];
        for (const row of [plainRow, shadedRow]) {
            const snapContrast = tokenCompositeContrast(snapStyle, row);
            const rowContrast = tokenCompositeContrast(rowStyle, row);
            const beatContrast = tokenCompositeContrast(beatStyle, row);
            const barContrast = tokenCompositeContrast(barStyle, row);
            expect(rowContrast).toBeGreaterThan(snapContrast);
            expect(beatContrast).toBeGreaterThan(rowContrast);
            expect(barContrast).toBeGreaterThan(beatContrast);
        }
    });

    it('draws the grid in the dark theme tokens when every token resolves to its fallback', () => {
        // Supplying the fallback path is the point: the rendered grid ink must
        // equal the dark alphas the fallback declares, not light-theme ink.
        vi.mocked(resolveToken).mockImplementation((_token, fallback) => fallback);
        const drawn = captureDrawnGrid();

        // Compare the colour strings without regard to how each is spaced.
        const withoutWhitespace = (value: string | undefined): string | undefined => value?.replaceAll(/\s+/gu, '');
        const expectDarkInk = (actual: string | undefined, token: PianoRollTestTokenName): void => {
            expect(withoutWhitespace(actual)).toBe(withoutWhitespace(darkPianoRollTestTokens[token]));
        };
        expectDarkInk(drawn.lineAtX(12), '--color-piano-roll-line-snap');
        expectDarkInk(drawn.lineAtX(48), '--color-piano-roll-line-beat');
        expectDarkInk(drawn.lineAtX(192), '--color-piano-roll-line-bar');
        expectDarkInk(drawn.rowLineAt(16), '--color-piano-roll-line-row');
        expectDarkInk(drawn.rowFillAt(16), '--color-piano-roll-row-shaded');
        expect(drawn.rowFillAt(32)).toBeUndefined();
    });

    it('paints the live lasso in the scrolled note frame until the path is cleared', () => {
        const path = [{ x: 100, y: 30 }];
        const deps = buildDeps({ lassoPathRef: { current: path } });
        const drawImage = vi.spyOn(ctx, 'drawImage');
        const lineTo = vi.spyOn(ctx, 'lineTo');
        const setTransform = vi.spyOn(ctx, 'setTransform');
        const setLineDash = vi.spyOn(ctx, 'setLineDash');
        renderHook(() => usePianoRollRenderer(deps));
        runTick();
        vi.clearAllMocks();

        path.push({ x: 190, y: 30 });
        runTick();
        expect(drawImage).toHaveBeenCalledOnce();
        expect(lineTo).toHaveBeenCalledWith(190, 30);
        expect(setLineDash).toHaveBeenCalledWith([4, 3]);
        vi.clearAllMocks();

        runTick();
        expect(drawImage).not.toHaveBeenCalled();

        deps.scrollRef.current!.scrollLeft = 48;
        runTick();
        expect(setTransform).toHaveBeenLastCalledWith(1, 0, 0, 1, -48, 0);
        expect(lineTo).toHaveBeenCalledWith(190, 30);
        vi.clearAllMocks();

        path.push({ x: 188, y: 81 });
        runTick();
        expect(drawImage).toHaveBeenCalledOnce();
        expect(lineTo).toHaveBeenCalledWith(188, 81);
        vi.clearAllMocks();

        deps.lassoPathRef.current = [
            { x: 110, y: 30 },
            { x: 176, y: 28 },
            { x: 182, y: 77 },
        ];
        runTick();
        expect(drawImage).toHaveBeenCalledOnce();
        expect(lineTo).toHaveBeenCalledWith(182, 77);
        expect(lineTo).not.toHaveBeenCalledWith(188, 81);
        vi.clearAllMocks();

        deps.lassoPathRef.current = null;
        runTick();
        expect(drawImage).toHaveBeenCalledOnce();
        expect(setLineDash).not.toHaveBeenCalledWith([4, 3]);
    });

    // A backing store sized to the whole arrangement made the reachable beat
    // count inversely proportional to zoom: a canvas dimension is finite, so
    // `beats * beatWidth * devicePixelRatio` had to fit inside it, and every
    // attempt to bound that product truncated one of the two. The backing store
    // must therefore not grow with content at all — a clip 100x longer than the
    // viewport gets the same backing store as an empty one, and the extra beats
    // live in CSS layout instead.
    it.each(['__proto__', 'constructor', 'toString'])(
        'paints the grid for the Object.prototype scale name %s as chromatic',
        (scaleType) => {
            const deps = buildDeps({ scaleType });
            renderHook(() => usePianoRollRenderer(deps));

            expect(() => runTick()).not.toThrow();
            expect(deps.canvasRef.current!.width).toBe(VIEWPORT_W);
        }
    );

    it('keeps the backing store at the viewport size no matter how long the clip is', () => {
        const emptyDeps = buildDeps();
        renderHook(() => usePianoRollRenderer(emptyDeps));
        runTick();
        const emptyWidth = emptyDeps.canvasRef.current!.width;

        mocks.trackState = {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'midi',
                    color: 'oklch(0.5 0.1 200)',
                    clips: [{ id: 'clip-1', type: 'midi', color: '', startBeat: 0, endBeat: 4000 }],
                },
            ],
        };
        mocks.midiState = {
            notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 3990, duration: 4, velocity: 100 }] },
        };
        const longDeps = buildDeps();
        renderHook(() => usePianoRollRenderer(longDeps));
        runTick();

        expect(longDeps.canvasRef.current!.width).toBe(VIEWPORT_W);
        expect(longDeps.canvasRef.current!.width).toBe(emptyWidth);
    });

    // The cached grid and the dynamic layers have to move by the same amount
    // or the picture tears apart the moment the user scrolls, so both origins
    // are asserted together against one scroll offset. The layers themselves
    // keep drawing in absolute content coordinates — the shift lives in the
    // context transform and in the blit position, nowhere else.
    it('puts the grid blit and the dynamic layers on the same scrolled origin', () => {
        const setTransform = vi.spyOn(ctx, 'setTransform');
        const drawImage = vi.spyOn(ctx, 'drawImage');
        const roundRect = vi.spyOn(ctx, 'roundRect');
        const fixture = {
            notesByClipId: {
                'clip-1': [{ id: 'n1', pitch: 60, startBeat: 35, duration: 2, velocity: 127 }],
            },
        };
        const deps = buildDeps({ notes: fixture.notesByClipId['clip-1'], scrollRef: scrollContainer(300) });
        renderHook(() => usePianoRollRenderer(deps));

        runTick();

        // Beat 35 at beatWidth 10 → content x 350, painted half a pixel in.
        expect(roundRect).toHaveBeenCalledWith(350.5, rowY(60) + 0.5, 19, 14, 2);
        // devicePixelRatio 1, translated left by the scroll offset, so content
        // x 350 lands 50px into a canvas that starts at content x 300.
        expect(setTransform).toHaveBeenLastCalledWith(1, 0, 0, 1, -300, 0);
        // The cache window starts half a viewport before the scroll offset
        // (300 - 180), and is blitted at that same origin.
        expect(drawImage).toHaveBeenCalledWith(expect.anything(), -180, 0);
    });

    // The key rail positions its labels from `getPianoRollRowTop`, so the
    // canvas must start its note rows at that same y. The first tick builds the
    // grid cache and then paints the dynamic layer, each shifting its origin
    // below the ruler once; a missing or wrong shift on either leg moves every
    // row (grid lines or notes) off the labels. Horizontal-only translates
    // (the cache's content-x shift) have y = 0 and are not row origins.
    it('moves both the grid cache and the dynamic layer to the first row top before drawing rows', () => {
        const translate = vi.spyOn(ctx, 'translate');
        const deps = buildDeps();
        renderHook(() => usePianoRollRenderer(deps));

        runTick();

        const rowOriginShifts = translate.mock.calls.filter(([, y]) => y !== 0);
        expect(rowOriginShifts).toEqual([
            [0, getPianoRollRowTop(0)],
            [0, getPianoRollRowTop(0)],
        ]);
    });

    // Every repaint walks the whole note list, including every frame of a
    // scroll, so a clip long enough to need scrolling is mostly off-viewport
    // work unless the slice is culled.
    it('skips notes outside the drawn slice', () => {
        const roundRect = vi.spyOn(ctx, 'roundRect');
        const fixture = {
            notesByClipId: {
                'clip-1': [
                    { id: 'near', pitch: 60, startBeat: 35, duration: 2, velocity: 127 },
                    { id: 'far', pitch: 60, startBeat: 3000, duration: 2, velocity: 127 },
                ],
            },
        };
        const deps = buildDeps({ notes: fixture.notesByClipId['clip-1'], scrollRef: scrollContainer(300) });
        renderHook(() => usePianoRollRenderer(deps));

        runTick();

        expect(roundRect).toHaveBeenCalledWith(350.5, rowY(60) + 0.5, 19, 14, 2);
        expect(roundRect).not.toHaveBeenCalledWith(30_000.5, rowY(60) + 0.5, 19, 14, 2);
    });

    it('paints the visible overhang of short primary and opened notes while culling offscreen notes', () => {
        const roundRect = vi.spyOn(ctx, 'roundRect');
        const primary = [
            { id: 'primary', pitch: 60, startBeat: 30, duration: 0.125, velocity: 100 },
            { id: 'offscreen', pitch: 61, startBeat: 29, duration: 0.125, velocity: 100 },
        ];
        const secondary = [{ id: 'secondary', pitch: 65, startBeat: 30, duration: 0.125, velocity: 100 }];
        mocks.trackState = {
            tracks: [
                { id: 'track-1', kind: 'midi', color: 'blue', clips: [{ id: 'clip-2', type: 'midi', color: 'red' }] },
            ],
        };
        const deps = buildDeps({
            notes: primary,
            openedClipIds: ['clip-2'],
            openedClipNotes: { 'clip-2': secondary },
            scrollRef: scrollContainer(303),
        });
        renderHook(() => usePianoRollRenderer(deps));
        runTick();

        expect(roundRect).toHaveBeenCalledWith(300.5, rowY(60) + 0.5, 3, 14, 2);
        expect(roundRect).toHaveBeenCalledWith(300.5, rowY(65) + 0.5, 3, 14, 2);
        expect(roundRect).not.toHaveBeenCalledWith(290.5, rowY(61) + 0.5, 3, 14, 2);
    });

    // A viewport-relative canvas that does not treat the scroll offset as a
    // repaint trigger freezes the whole picture while scrolling — the dirty
    // check would see identical notes, identical stores and an unchanged grid
    // key and skip the frame, leaving the previous slice on screen.
    it('repaints when only the scroll offset changed', () => {
        const drawImage = vi.spyOn(ctx, 'drawImage');
        const scrollRef = scrollContainer(0);
        const deps = buildDeps({ scrollRef });
        renderHook(() => usePianoRollRenderer(deps));

        runTick();
        expect(drawImage).toHaveBeenCalledTimes(1);
        runTick();
        expect(drawImage).toHaveBeenCalledTimes(1);

        scrollRef.current.scrollLeft = 40;
        runTick();

        expect(drawImage).toHaveBeenCalledTimes(2);
    });

    // Scrolling must not re-stroke the grid every frame. The cache spans a
    // window wider than the viewport, so travel inside it costs a blit only;
    // leaving it rebuilds once. `drawBackground`'s fill is the cache rebuild's
    // own signature — it is the only full-height fillRect of the cache width.
    it('rebuilds the grid cache only when the scroll offset leaves the cached window', () => {
        const fillRect = vi.spyOn(ctx, 'fillRect');
        const scrollRef = scrollContainer(0);
        const deps = buildDeps({ scrollRef });
        renderHook(() => usePianoRollRenderer(deps));

        runTick();
        const cacheWidth = VIEWPORT_W * 2;
        const rebuilds = (): number =>
            fillRect.mock.calls.filter((call) => call[2] === cacheWidth && call[3] === CONTENT_H).length;
        expect(rebuilds()).toBe(1);

        // Inside the cached window: 40 frames of scrolling, no rebuild.
        for (let step = 1; step <= 40; step++) {
            scrollRef.current.scrollLeft = step * 4;
            runTick();
        }
        expect(rebuilds()).toBe(1);

        // Past the cached window's right edge → exactly one rebuild.
        scrollRef.current.scrollLeft = VIEWPORT_W * 2;
        runTick();
        expect(rebuilds()).toBe(2);
    });

    // Nothing is drawn into a backing store whose size is a lie: before the
    // scroll container is laid out its clientWidth is 0, which would otherwise
    // size the canvas from a negative viewport width.
    it('skips the frame while the scroll container has no measurable width', () => {
        const drawImage = vi.spyOn(ctx, 'drawImage');
        const deps = buildDeps({ scrollRef: scrollContainer(0, 0) });
        renderHook(() => usePianoRollRenderer(deps));

        runTick();

        expect(drawImage).not.toHaveBeenCalled();
        expect(deps.canvasRef.current!.width).toBe(300); // untouched jsdom default
    });

    it('blits the cached grid on a repaint and skips repainting when nothing changed', () => {
        const drawImage = vi.spyOn(ctx, 'drawImage');
        const deps = buildDeps();
        renderHook(() => usePianoRollRenderer(deps));

        runTick();
        expect(drawImage).toHaveBeenCalledTimes(1);

        runTick();
        expect(drawImage).toHaveBeenCalledTimes(1);
    });

    it('repaints the ruler bar labels in the app sans font once fonts finish loading', () => {
        let sansFamily = "'First Sans', sans-serif";
        vi.mocked(resolveToken).mockImplementation((token, fallback) =>
            token === '--font-sans' ? sansFamily : fallback
        );
        const fonts = Object.assign(new EventTarget(), { status: 'loaded', ready: Promise.resolve() });
        Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
        const firstBarFonts: string[] = [];
        vi.spyOn(ctx, 'fillText').mockImplementation((text) => {
            if (text === '1') {
                firstBarFonts.push(ctx.font);
            }
        });
        const deps = buildDeps();
        renderHook(() => usePianoRollRenderer(deps));
        runTick();
        expect(firstBarFonts.at(-1)).toContain('First Sans');

        sansFamily = "'Later Sans', sans-serif";
        ctx.font = '';
        act(() => {
            fonts.dispatchEvent(new Event('loadingdone'));
        });
        runTick();

        expect(firstBarFonts.at(-1)).toContain('Later Sans');
        Reflect.deleteProperty(document, 'fonts');
    });

    const gridCanvases = () => document.querySelectorAll<HTMLCanvasElement>('canvas[aria-hidden="true"]');

    it('keeps one hidden grid canvas across grid rebuilds and removes it on unmount', () => {
        const drawImage = vi.spyOn(ctx, 'drawImage');
        let deps = buildDeps();
        const { rerender, unmount } = renderHook(() => usePianoRollRenderer(deps));
        runTick();
        expect(gridCanvases()).toHaveLength(1);
        const grid = gridCanvases()[0]!;
        expect(grid.style.display).toBe('none');
        expect(drawImage.mock.calls.at(-1)?.[0]).toBe(grid);
        expect([grid.width, grid.height]).toEqual([VIEWPORT_W * 2, CONTENT_H]);

        deps = { ...deps, rowHeight: 8 };
        rerender();
        runTick();

        expect(gridCanvases()).toHaveLength(1);
        expect(gridCanvases()[0]).toBe(grid);
        expect(drawImage.mock.calls.at(-1)?.[0]).toBe(grid);
        expect([grid.width, grid.height]).toEqual([VIEWPORT_W * 2, 1042]);

        unmount();

        expect(gridCanvases()).toHaveLength(0);
    });

    it('rebuilds the grid on the same canvas when a font arrives', () => {
        const fonts = Object.assign(new EventTarget(), { status: 'loaded', ready: Promise.resolve() });
        Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
        const fillRect = vi.spyOn(ctx, 'fillRect');
        const rebuilds = (): number =>
            fillRect.mock.calls.filter((call) => call[2] === VIEWPORT_W * 2 && call[3] === CONTENT_H).length;
        const deps = buildDeps();
        renderHook(() => usePianoRollRenderer(deps));
        runTick();
        const grid = gridCanvases()[0];
        expect(grid).toBeDefined();
        expect(rebuilds()).toBe(1);

        act(() => {
            fonts.dispatchEvent(new Event('loadingdone'));
        });
        runTick();

        expect(rebuilds()).toBe(2);
        expect(gridCanvases()).toHaveLength(1);
        expect(gridCanvases()[0]).toBe(grid);
        Reflect.deleteProperty(document, 'fonts');
    });

    it('the returned draw() invalidates the sentinels so the next tick repaints', () => {
        const drawImage = vi.spyOn(ctx, 'drawImage');
        const deps = buildDeps();
        const { result, rerender } = renderHook(() => usePianoRollRenderer(deps));

        runTick();
        runTick();
        expect(drawImage).toHaveBeenCalledTimes(1);

        // The live draw() lands in the ref inside the mount effect, after the
        // first render returned the initial noop — consumers (PianoRoll) pick
        // it up on their next render, so re-render before invoking it.
        rerender();
        result.current();
        runTick();
        expect(drawImage).toHaveBeenCalledTimes(2);
    });

    it('paints and invalidates each projected editable layer independently of raw MIDI', () => {
        const roundRect = vi.spyOn(ctx, 'roundRect');
        const drawImage = vi.spyOn(ctx, 'drawImage');
        const strokes: Array<{ rect: unknown[]; width: number }> = [];
        vi.spyOn(ctx, 'stroke').mockImplementation(() => {
            strokes.push({ rect: roundRect.mock.lastCall ?? [], width: ctx.lineWidth });
        });
        const primary = [{ id: 'primary', pitch: 60, startBeat: 2, duration: 2, velocity: 127 }];
        const secondary = [
            { id: 'secondary', pitch: 65, startBeat: 4, duration: 2, velocity: 100 },
            { id: 'unselected', pitch: 67, startBeat: 12, duration: 2, velocity: 100 },
        ];
        mocks.midiState = {
            notesByClipId: {
                'clip-1': [{ id: 'raw-primary', pitch: 50, startBeat: 9, duration: 1, velocity: 100 }],
                'clip-2': [{ id: 'raw-secondary', pitch: 51, startBeat: 10, duration: 1, velocity: 100 }],
            },
        };
        mocks.trackState = {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'midi',
                    color: 'blue',
                    clips: [
                        { id: 'clip-1', type: 'midi', color: 'blue' },
                        { id: 'clip-2', type: 'midi', color: 'red' },
                    ],
                },
            ],
        };
        let deps = {
            ...buildDeps({
                notes: primary,
                openedClipIds: ['clip-1', 'clip-2'],
                selectedNoteIds: new Set(['primary', 'secondary']),
            }),
            openedClipNotes: { 'clip-2': secondary },
        };
        const { rerender } = renderHook(() => usePianoRollRenderer(deps));
        const rect = (beat: number, pitch: number): number[] => [beat * 10 + 0.5, rowY(pitch) + 0.5, 19, 14, 2];
        // The edge is stroked inside the fill.
        const edge = (beat: number, pitch: number, width: number): number[] => [
            beat * 10 + 0.5 + width / 2,
            rowY(pitch) + 0.5 + width / 2,
            19 - width,
            14 - width,
            2 - width / 2,
        ];
        runTick();
        expect(roundRect).toHaveBeenCalledWith(...rect(2, 60));
        expect(roundRect).toHaveBeenCalledWith(...rect(4, 65));
        expect(strokes).toContainEqual({ rect: edge(2, 60, 1.5), width: 1.5 });
        expect(strokes).toContainEqual({ rect: edge(4, 65, 1.5), width: 1.5 });
        expect(strokes).toContainEqual({ rect: edge(12, 67, 1), width: 1 });
        expect(roundRect).not.toHaveBeenCalledWith(90.5, rowY(50) + 0.5, 9, 14, 2);
        expect(roundRect).not.toHaveBeenCalledWith(100.5, rowY(51) + 0.5, 9, 14, 2);
        runTick();
        expect(drawImage).toHaveBeenCalledTimes(1);

        roundRect.mockClear();
        deps = { ...deps, notes: [{ ...primary[0]!, startBeat: 6, pitch: 61 }] };
        rerender();
        runTick();
        expect(drawImage).toHaveBeenCalledTimes(2);
        expect(roundRect).toHaveBeenCalledWith(...rect(6, 61));
        expect(roundRect).not.toHaveBeenCalledWith(...rect(2, 60));
        roundRect.mockClear();
        deps = {
            ...deps,
            openedClipNotes: { 'clip-2': [{ ...secondary[0]!, startBeat: 8, pitch: 66 }, secondary[1]!] },
        };
        rerender();
        runTick();
        expect(drawImage).toHaveBeenCalledTimes(3);
        expect(roundRect).toHaveBeenCalledWith(...rect(8, 66));
        expect(roundRect).not.toHaveBeenCalledWith(...rect(4, 65));
        roundRect.mockClear();
        deps = { ...deps, openedClipNotes: { 'clip-2': [] } };
        rerender();
        runTick();
        expect(drawImage).toHaveBeenCalledTimes(4);
        expect(roundRect).not.toHaveBeenCalledWith(...rect(8, 66));
        runTick();
        expect(drawImage).toHaveBeenCalledTimes(4);
        deps = { ...deps, openedClipIds: ['clip-1'], openedClipNotes: { 'clip-2': [] } };
        rerender();
        runTick();
        expect(drawImage).toHaveBeenCalledTimes(5);
        expect(roundRect).not.toHaveBeenCalledWith(...rect(8, 66));
    });

    it.each([8, 32])('draws notes and resizes the backing store at row height %i', (height) => {
        const roundRect = vi.spyOn(ctx, 'roundRect');
        const deps = buildDeps({
            rowHeight: height,
            notes: [{ id: 'n1', pitch: 60, startBeat: 2, duration: 2, velocity: 127 }],
        });
        renderHook(() => usePianoRollRenderer(deps));
        runTick();
        expect(deps.canvasRef.current!.height).toBe(18 + 128 * height);
        expect(roundRect).toHaveBeenCalledWith(20.5, 67 * height + 0.5, 19, height - 2, 2);
    });

    it('draws each active note of the clip at its beat/pitch cell', () => {
        const roundRect = vi.spyOn(ctx, 'roundRect');
        const fixture = {
            notesByClipId: {
                'clip-1': [{ id: 'n1', pitch: 60, startBeat: 2, duration: 2, velocity: 127 }],
            },
        };
        const deps = buildDeps({ notes: fixture.notesByClipId['clip-1'] });
        renderHook(() => usePianoRollRenderer(deps));

        runTick();

        expect(roundRect).toHaveBeenCalledWith(20.5, rowY(60) + 0.5, 19, 14, 2);
    });

    it('renders the drag preview offset instead of the committed position during a move', () => {
        const roundRect = vi.spyOn(ctx, 'roundRect');
        const fixture = {
            notesByClipId: {
                'clip-1': [{ id: 'n1', pitch: 60, startBeat: 2, duration: 2, velocity: 127 }],
            },
        };
        const deps = buildDeps({
            notes: fixture.notesByClipId['clip-1'],
            dragPreviewRef: { current: { noteIds: new Set(['n1']), beatDelta: 1, pitchDelta: 2 } },
        });
        renderHook(() => usePianoRollRenderer(deps));

        runTick();

        expect(roundRect).toHaveBeenCalledWith(30.5, rowY(62) + 0.5, 19, 14, 2);
        expect(roundRect).not.toHaveBeenCalledWith(20.5, rowY(60) + 0.5, 19, 14, 2);
    });

    it('applies a duration override during a right-edge resize preview', () => {
        const roundRect = vi.spyOn(ctx, 'roundRect');
        const fixture = {
            notesByClipId: {
                'clip-1': [{ id: 'n1', pitch: 60, startBeat: 2, duration: 2, velocity: 127 }],
            },
        };
        const deps = buildDeps({
            notes: fixture.notesByClipId['clip-1'],
            dragPreviewRef: {
                current: {
                    noteIds: new Set(['n1']),
                    beatDelta: 0,
                    pitchDelta: 0,
                    durationOverride: new Map([['n1', 4]]),
                },
            },
        });
        renderHook(() => usePianoRollRenderer(deps));

        runTick();

        expect(roundRect).toHaveBeenCalledWith(20.5, rowY(60) + 0.5, 39, 14, 2);
    });

    describe('silent region shading', () => {
        const NOTE_AREA_H = 2048;
        const withClip = (clip: Partial<(typeof mocks.trackState.tracks)[number]['clips'][number]>): void => {
            mocks.trackState = {
                tracks: [
                    {
                        id: 'track-1',
                        kind: 'midi',
                        color: 'oklch(0.5 0.1 200)',
                        clips: [{ id: 'clip-1', type: 'midi', color: '', startBeat: 0, endBeat: 16, ...clip }],
                    },
                ],
            };
        };

        // Grid lines sit where the window's edges do, so only the fills in the veil's and the edge
        // lines' own colours tell the shading apart.
        const recordSilentFills = (): number[][] => {
            const silentStyles = new Set(['#000000', '#f0ece7']);
            const fills: number[][] = [];
            vi.spyOn(ctx, 'fillRect').mockImplementation((x, y, width, height) => {
                if (typeof ctx.fillStyle === 'string' && silentStyles.has(ctx.fillStyle)) {
                    fills.push([x, y, width, height]);
                }
            });
            return fills;
        };

        it('shades from the clip end to the right edge of the drawn grid', () => {
            const fills = recordSilentFills();
            withClip({ endBeat: 16 });
            renderHook(() => usePianoRollRenderer(buildDeps({ beatWidth: 10 })));

            runTick();

            expect(fills).toContainEqual([160, 0, 200, NOTE_AREA_H]);
            expect(fills).toContainEqual([160, 0, 1, NOTE_AREA_H]);
        });

        it('draws no parting strip for a note that starts where the clip has ended', () => {
            const fillRect = vi.spyOn(ctx, 'fillRect');
            withClip({ endBeat: 16 });
            const notes = [
                { id: 'inside', pitch: 60, startBeat: 2, duration: 2, velocity: 100 },
                { id: 'outside', pitch: 60, startBeat: 16, duration: 2, velocity: 100 },
            ];
            renderHook(() => usePianoRollRenderer(buildDeps({ beatWidth: 10, notes })));

            runTick();

            expect(fillRect).toHaveBeenCalledWith(19.5, rowY(60) + 0.5, 1.5, 14);
            expect(fillRect).not.toHaveBeenCalledWith(159.5, rowY(60) + 0.5, 1.5, 14);
        });

        it('shades before the window start when the clip is left-trimmed', () => {
            const fills = recordSilentFills();
            withClip({ endBeat: 16, midiOffsetBeats: 2 });
            renderHook(() => usePianoRollRenderer(buildDeps()));

            runTick();

            expect(fills).toContainEqual([0, 0, 20, NOTE_AREA_H]);
            expect(fills).toContainEqual([180, 0, 180, NOTE_AREA_H]);
        });

        it('shades from the loop end while the clip loops', () => {
            const fills = recordSilentFills();
            withClip({ endBeat: 16, loopEnabled: true, loopLength: 8 });
            renderHook(() => usePianoRollRenderer(buildDeps()));

            runTick();

            expect(fills).toContainEqual([80, 0, 280, NOTE_AREA_H]);
            expect(fills).toContainEqual([80, 0, 1, NOTE_AREA_H]);
        });

        it('carries a trimmed loop back by its anchor advance, with a line at each edge', () => {
            const fills = recordSilentFills();
            // Trimmed 2 beats past the anchor: the window is [3 - 2, 3 - 2 + 8).
            withClip({
                startBeat: 4,
                endBeat: 20,
                midiOffsetBeats: 3,
                loopEnabled: true,
                loopLength: 8,
                loopOriginBeat: 2,
            });
            renderHook(() => usePianoRollRenderer(buildDeps()));

            runTick();

            expect(fills).toContainEqual([0, 0, 10, NOTE_AREA_H]);
            expect(fills).toContainEqual([10, 0, 1, NOTE_AREA_H]);
            expect(fills).toContainEqual([90, 0, 270, NOTE_AREA_H]);
            expect(fills).toContainEqual([90, 0, 1, NOTE_AREA_H]);
        });

        it('ignores a stale loop anchor while the loop is off', () => {
            const fills = recordSilentFills();
            withClip({ startBeat: 4, endBeat: 20, midiOffsetBeats: 3, loopEnabled: false, loopOriginBeat: 2 });
            renderHook(() => usePianoRollRenderer(buildDeps()));

            runTick();

            expect(fills).toContainEqual([0, 0, 30, NOTE_AREA_H]);
        });

        it('paints under the notes of other open clips, which play by their own span', () => {
            const fillRect = vi.spyOn(ctx, 'fillRect');
            const roundRect = vi.spyOn(ctx, 'roundRect');
            const fixture = {
                notesByClipId: {
                    'clip-2': [{ id: 'o1', pitch: 65, startBeat: 20, duration: 1, velocity: 100 }],
                },
            };
            mocks.trackState = {
                tracks: [
                    {
                        id: 'track-1',
                        kind: 'midi',
                        color: 'oklch(0.5 0.1 200)',
                        clips: [
                            { id: 'clip-1', type: 'midi', color: '', startBeat: 0, endBeat: 16 },
                            { id: 'clip-2', type: 'midi', color: 'oklch(0.7 0.1 20)', startBeat: 0, endBeat: 32 },
                        ],
                    },
                ],
            };
            renderHook(() =>
                usePianoRollRenderer(
                    buildDeps({ openedClipIds: ['clip-1', 'clip-2'], openedClipNotes: fixture.notesByClipId })
                )
            );

            runTick();

            const shadeCall = fillRect.mock.calls.findIndex((args) => args[0] === 160 && args[2] === 200);
            const noteCall = roundRect.mock.calls.findIndex((args) => args[0] === 200.5);
            expect(shadeCall).toBeGreaterThanOrEqual(0);
            expect(noteCall).toBeGreaterThanOrEqual(0);
            expect(fillRect.mock.invocationCallOrder[shadeCall]).toBeLessThan(
                roundRect.mock.invocationCallOrder[noteCall]!
            );
        });

        it('shades nothing for a clip without a finite span', () => {
            const fills = recordSilentFills();
            withClip({ endBeat: undefined });
            renderHook(() => usePianoRollRenderer(buildDeps()));

            runTick();

            expect(fills).toEqual([]);
        });
    });

    it('draws the drag-to-create preview rectangle', () => {
        const roundRect = vi.spyOn(ctx, 'roundRect');
        const deps = buildDeps({
            drawPreviewRef: { current: { beat: 1, pitch: 60, duration: 2 } },
        });
        renderHook(() => usePianoRollRenderer(deps));

        runTick();

        expect(roundRect).toHaveBeenCalledWith(10.5, rowY(60) + 0.5, 19, 14, 2);
    });

    it('draws the rubber-band rectangle with a dashed stroke', () => {
        const strokeRect = vi.spyOn(ctx, 'strokeRect');
        const setLineDash = vi.spyOn(ctx, 'setLineDash');
        const deps = buildDeps({
            rubberBandRef: { current: { x: 5, y: 6, w: 7, h: 8 } },
        });
        renderHook(() => usePianoRollRenderer(deps));

        runTick();

        expect(strokeRect).toHaveBeenCalledWith(5, 6, 7, 8);
        expect(setLineDash).toHaveBeenCalledWith([4, 4]);
    });

    it('draws the step cursor column when step input is active', () => {
        const fillRect = vi.spyOn(ctx, 'fillRect');
        const setLineDash = vi.spyOn(ctx, 'setLineDash');
        const deps = buildDeps({ stepInput: true, stepBeat: 4, stepPitch: 60 });
        renderHook(() => usePianoRollRenderer(deps));

        runTick();

        expect(setLineDash).toHaveBeenCalledWith([4, 3]);
        expect(fillRect).toHaveBeenCalledWith(40, 0, 10, 2048);
        expect(fillRect).toHaveBeenCalledWith(0, rowY(60), 360, 16);
    });

    it('draws ghost notes from other MIDI tracks only when the toggle is on', () => {
        const fillRect = vi.spyOn(ctx, 'fillRect');
        mocks.midiState = {
            notesByClipId: {
                'clip-ghost': [{ id: 'g1', pitch: 70, startBeat: 0, duration: 1, velocity: 100 }],
            },
        };
        mocks.trackState = {
            tracks: [
                { id: 'track-1', kind: 'midi', color: 'oklch(0.5 0.1 200)', clips: [] },
                {
                    id: 'track-2',
                    kind: 'midi',
                    color: 'oklch(0.6 0.1 100)',
                    clips: [{ id: 'clip-ghost', type: 'midi', color: '' }],
                },
            ],
        };

        const deps = buildDeps({ showGhostNotes: true });
        renderHook(() => usePianoRollRenderer(deps));
        runTick();
        expect(fillRect).toHaveBeenCalledWith(1, rowY(70) + 7, 8, 1.5);

        fillRect.mockClear();
        const depsOff = buildDeps({ showGhostNotes: false });
        renderHook(() => usePianoRollRenderer(depsOff));
        runTick();
        expect(fillRect).not.toHaveBeenCalledWith(1, rowY(70) + 7, 8, 1.5);
    });

    it('draws notes of other simultaneously opened clips', () => {
        const roundRect = vi.spyOn(ctx, 'roundRect');
        const fixture = {
            notesByClipId: {
                'clip-2': [{ id: 'o1', pitch: 65, startBeat: 4, duration: 2, velocity: 100 }],
            },
        };
        mocks.trackState = {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'midi',
                    color: 'oklch(0.5 0.1 200)',
                    clips: [{ id: 'clip-2', type: 'midi', color: 'oklch(0.7 0.1 20)' }],
                },
            ],
        };
        const deps = buildDeps({ openedClipIds: ['clip-2'], openedClipNotes: fixture.notesByClipId });
        renderHook(() => usePianoRollRenderer(deps));

        runTick();

        expect(roundRect).toHaveBeenCalledWith(40.5, rowY(65) + 0.5, 19, 14, 2);
    });

    it('applies drag preview offsets to secondary opened clip notes during drag', () => {
        const roundRect = vi.spyOn(ctx, 'roundRect');
        const fixture = {
            notesByClipId: {
                'clip-2': [{ id: 'o1', pitch: 65, startBeat: 4, duration: 2, velocity: 100 }],
            },
        };
        mocks.trackState = {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'midi',
                    color: 'oklch(0.5 0.1 200)',
                    clips: [{ id: 'clip-2', type: 'midi', color: 'oklch(0.7 0.1 20)' }],
                },
            ],
        };
        const deps = buildDeps({
            openedClipIds: ['clip-2'],
            openedClipNotes: fixture.notesByClipId,
            dragPreviewRef: {
                current: {
                    noteIds: new Set(['o1']),
                    beatDelta: 2,
                    pitchDelta: 1,
                },
            },
        });
        renderHook(() => usePianoRollRenderer(deps));

        runTick();

        expect(roundRect).toHaveBeenCalledWith(60.5, rowY(66) + 0.5, 19, 14, 2);
    });

    it('sizes the ruler canvas to the viewport and repaints it only for a new horizontal offset', () => {
        const fillRect = vi.spyOn(ctx, 'fillRect');
        const rulerGrounds = (): number[] =>
            fillRect.mock.calls.filter((call) => call[2] === VIEWPORT_W && call[3] === 18).map((call) => call[0]);
        const scrollRef = scrollContainer(0);
        const ruler = document.createElement('canvas');
        const deps = buildDeps({ scrollRef, rulerRef: { current: ruler } });
        const { result, rerender } = renderHook(() => usePianoRollRenderer(deps));
        runTick();

        expect([ruler.width, ruler.height]).toEqual([VIEWPORT_W, 18]);
        expect(ruler.style.width).toBe(`${VIEWPORT_W}px`);
        expect(rulerGrounds()).toEqual([0]);

        rerender();
        result.current();
        runTick();
        expect(rulerGrounds()).toEqual([0]);

        scrollRef.current.scrollLeft = 40;
        runTick();
        expect(rulerGrounds()).toEqual([0, 40]);
    });

    it('paints the ruler shifted by the horizontal scroll', () => {
        let transform: unknown[] = [];
        const groundTransforms: unknown[][] = [];
        vi.spyOn(ctx, 'setTransform').mockImplementation((...args: unknown[]) => {
            transform = args;
        });
        vi.spyOn(ctx, 'fillRect').mockImplementation((_x, _y, width, height) => {
            if (width === VIEWPORT_W && height === 18) {
                groundTransforms.push(transform);
            }
        });
        renderHook(() => usePianoRollRenderer(buildDeps({ scrollRef: scrollContainer(40) })));

        runTick();

        expect(groundTransforms).toEqual([[1, 0, 0, 1, -40, 0]]);
    });

    it('shows the ruler canvas at its backing height when 18px is not a whole number of device pixels', () => {
        vi.stubGlobal('devicePixelRatio', 1.25);
        const ruler = document.createElement('canvas');
        renderHook(() => usePianoRollRenderer(buildDeps({ rulerRef: { current: ruler } })));

        runTick();

        expect([ruler.height, ruler.style.height]).toEqual([23, '18.4px']);
    });

    it('repaints with lighter ends on the note the pointer is over', () => {
        const fillRect = vi.spyOn(ctx, 'fillRect');
        const deps = buildDeps({ notes: [{ id: 'n1', pitch: 60, startBeat: 2, duration: 4, velocity: 100 }] });
        const pointed = createPianoRollPointedSignal();
        renderHook(() => usePianoRollRenderer({ ...deps, pointed }));
        runTick();
        expect(fillRect).not.toHaveBeenCalledWith(20.5, rowY(60) + 0.5, 4, 14);

        pointed.set({ pitch: 60, noteId: 'n1' });
        runTick();

        expect(fillRect).toHaveBeenCalledWith(20.5, rowY(60) + 0.5, 4, 14);
        expect(fillRect).toHaveBeenCalledWith(55.5, rowY(60) + 0.5, 4, 14);
    });

    it('frames a dragged note in ink', () => {
        const edges: unknown[] = [];
        vi.spyOn(ctx, 'stroke').mockImplementation(() => {
            edges.push(ctx.strokeStyle);
        });
        const deps = buildDeps({
            notes: [{ id: 'n1', pitch: 60, startBeat: 2, duration: 2, velocity: 100 }],
            dragPreviewRef: { current: { noteIds: new Set(['n1']), beatDelta: 1, pitchDelta: 0 } },
        });
        renderHook(() => usePianoRollRenderer(deps));

        runTick();

        expect(edges).toEqual(['#f0ece7']);
    });

    it('cancels the animation frame loop on unmount', () => {
        const deps = buildDeps();
        const { unmount } = renderHook(() => usePianoRollRenderer(deps));

        unmount();

        expect(cancelRaf).toHaveBeenCalled();
    });

    it('rebuilds the grid cache and repaints the ruler when the clip moves to startBeat 5.37', () => {
        const fillRect = vi.spyOn(ctx, 'fillRect');
        const fillText = vi.spyOn(ctx, 'fillText');
        const ruler = document.createElement('canvas');
        mocks.trackState = {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'midi',
                    color: 'blue',
                    clips: [{ id: 'clip-1', type: 'midi', color: 'blue', startBeat: 0, endBeat: 8 }],
                },
            ],
        };
        const deps = buildDeps({ beatWidth: 48, gridSnap: 1, rulerRef: { current: ruler } });
        renderHook(() => usePianoRollRenderer(deps));

        runTick();
        const noteAreaHeight = 128 * ROW_HEIGHT;
        expect(fillRect).toHaveBeenCalledWith(0, 0, 1, noteAreaHeight);
        expect(fillText).toHaveBeenCalledWith('1', 4, 13);

        fillRect.mockClear();
        fillText.mockClear();
        mocks.trackState = {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'midi',
                    color: 'blue',
                    clips: [{ id: 'clip-1', type: 'midi', color: 'blue', startBeat: 5.37, endBeat: 13.37 }],
                },
            ],
        };
        runTick();

        // Song beat 6 lands at clipBeat 0.63 (30.24px -> 30px); song bar 8 lands at clipBeat 2.63 (126.24px -> 126px).
        expect(fillRect).toHaveBeenCalledWith(30, 0, 1, noteAreaHeight);
        expect(fillRect).toHaveBeenCalledWith(126, 0, 1, noteAreaHeight);
        expect(fillText).toHaveBeenCalledWith('2.3', 34, 13);
        expect(fillText).toHaveBeenCalledWith('3', 130, 13);
    });
});
