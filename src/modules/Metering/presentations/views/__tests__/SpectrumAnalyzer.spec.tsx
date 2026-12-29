/**
 * SpectrumAnalyzer spec.
 *
 * Two claims are under test:
 *  - the component renders (smoke);
 *  - the useCase bindings are live: the mounted component reads frequency
 *    data from the analyser the use cases select for master vs track mode,
 *    that data shapes the painted spectrum, and the animation-frame loop
 *    keeps re-reading until unmount.
 *
 * The analyser, the 2D context, and the animation clock are controlled
 * fakes; a red here means one of those bindings is actually broken.
 */
import { render, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { dbToYLiveAnalyser as dbToY, freqToLogX } from '#/components/daw/spectrumMath';
import { TooltipProvider } from '#/components/ui/tooltip';
import { getAudioSampleRate, getTrackSpectrumAnalyser } from '#/modules/AudioEngine/useCases';
import { METER_FLOOR_DB } from '#/utils/audioLevelLaw';

import { SCREEN_INSET_PX, SCREEN_LABEL_SIZE_PX } from '../../renderers/screenPalette';
import { SpectrumAnalyzer } from '../SpectrumAnalyzer';

const SAMPLE_RATE = 48_000;
const BIN_COUNT = 1024;
const HZ_PER_BIN = SAMPLE_RATE / 2 / BIN_COUNT;
const WIDTH = 300;
const HEIGHT = 120;
const NYQUIST_CAP = Math.min(22_000, SAMPLE_RATE / 2);
/** Inset, 20px dB label column, inset: where horizontal grid lines start. */
const GRID_GUTTER_PX = 26;
/** Height of one label line, which is the label font size. */
const LABEL_LINE_PX = SCREEN_LABEL_SIZE_PX;
/** The plot sits above the frequency-label strip (one label line plus the inset). */
const PLOT_HEIGHT = HEIGHT - LABEL_LINE_PX - SCREEN_INSET_PX;

type Point = { x: number; y: number };
type PathOp = { op: 'moveTo' | 'lineTo'; x: number; y: number };
/** Pairs the flat moveTo/lineTo vertex list back into its segments. */
const segmentsOf = (path: Point[]): Array<[Point, Point]> => {
    const segments: Array<[Point, Point]> = [];
    for (let index = 0; index + 1 < path.length; index += 2) {
        segments.push([path[index]!, path[index + 1]!]);
    }
    return segments;
};

/** A spectrum that is silent everywhere except one 0 dB bin. */
const spectrumWithToneAt =
    (hz: number) =>
    (target: Float32Array): void => {
        target.fill(-100);
        target[Math.round(hz / HZ_PER_BIN)] = 0;
    };
const silentSpectrum = (target: Float32Array): void => {
    target.fill(-100);
};

/** Fakes one AnalyserNode and records every read buffer handed to it. */
const createFakeAnalyser = (binCount = BIN_COUNT) => {
    const analyser = {
        frequencyBinCount: binCount,
        /** Length of each Float32Array the component passed to a read. */
        reads: [] as number[],
        getFloatFrequencyData: (target: Float32Array): void => {
            analyser.reads.push(target.length);
            writeSpectrum(target);
        },
    };
    return analyser;
};
type FakeAnalyser = ReturnType<typeof createFakeAnalyser>;

/**
 * Module state the mocked useCases hand out. Defaults exist because vi.mock
 * is file-wide: the untouched smoke test renders through the same bindings.
 * The bindings describe reassigns fresh fakes per test.
 */
let writeSpectrum: (target: Float32Array) => void = silentSpectrum;
let masterAnalyser: FakeAnalyser = createFakeAnalyser();
let trackAnalyser: FakeAnalyser | null = createFakeAnalyser();

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getMasterSpectrumAnalyser: vi.fn(() => masterAnalyser),
    getTrackSpectrumAnalyser: vi.fn(() => trackAnalyser),
    getAudioSampleRate: vi.fn(() => SAMPLE_RATE),
}));

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

describe('SpectrumAnalyzer', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render without crashing', () => {
        renderWithTooltip(<SpectrumAnalyzer />);
        expect(document.body).toBeTruthy();
    });
});

describe('SpectrumAnalyzer — useCase bindings', () => {
    let frameCallbacks: FrameRequestCallback[];
    let cancelledFrameIds: number[];
    /** Every path handed to stroke(), as the vertices it contained. */
    let strokedPaths: Array<Array<{ x: number; y: number }>>;
    /** Every path handed to stroke(), preserving moveTo vs lineTo per vertex. */
    let strokedPathOps: PathOp[][];
    /** Every value assigned to shadowBlur on the 2D context. */
    let shadowBlurWrites: number[];
    /** Count of fill() calls on the 2D context. */
    let fillCalls: number;
    /** Every fillText call, with the text baseline in force when it was drawn. */
    let labelDraws: Array<{ text: string; x: number; y: number; baseline: string }>;
    /** Ordered names of the save, clip, stroke and restore calls on the 2D context. */
    let stateEvents: string[];
    /** The rectangle passed to each clip() call. */
    let clipRects: number[][];
    /** Every setTransform() call on the 2D context. */
    let transforms: number[][];
    let originalGetContext: typeof HTMLCanvasElement.prototype.getContext;
    let originalDevicePixelRatio: number;

    const createRecordingContext = () => {
        let currentPath: Array<{ x: number; y: number }> = [];
        let currentOps: PathOp[] = [];
        let currentBaseline = 'alphabetic';
        let pendingRect: number[] = [];
        return {
            clearRect: vi.fn(),
            beginPath: vi.fn(() => {
                currentPath = [];
                currentOps = [];
            }),
            save: vi.fn(() => {
                stateEvents.push('save');
            }),
            restore: vi.fn(() => {
                stateEvents.push('restore');
            }),
            rect: vi.fn((x: number, y: number, w: number, h: number) => {
                pendingRect = [x, y, w, h];
            }),
            clip: vi.fn(() => {
                stateEvents.push('clip');
                clipRects.push(pendingRect);
            }),
            setTransform: vi.fn((...args: number[]) => {
                transforms.push(args);
            }),
            fill: vi.fn(() => {
                fillCalls += 1;
            }),
            fillRect: vi.fn(),
            moveTo: vi.fn((x: number, y: number) => {
                currentPath.push({ x, y });
                currentOps.push({ op: 'moveTo', x, y });
            }),
            lineTo: vi.fn((x: number, y: number) => {
                currentPath.push({ x, y });
                currentOps.push({ op: 'lineTo', x, y });
            }),
            stroke: vi.fn(() => {
                stateEvents.push('stroke');
                strokedPaths.push([...currentPath]);
                strokedPathOps.push([...currentOps]);
            }),
            fillText: vi.fn((text: string, x: number, y: number) => {
                labelDraws.push({ text, x, y, baseline: currentBaseline });
            }),
            closePath: vi.fn(),
            fillStyle: '',
            strokeStyle: '',
            lineWidth: 0,
            font: '',
            textAlign: 'left',
            get textBaseline(): string {
                return currentBaseline;
            },
            set textBaseline(value: string) {
                currentBaseline = value;
            },
            shadowColor: '',
            get shadowBlur(): number {
                return 0;
            },
            set shadowBlur(value: number) {
                shadowBlurWrites.push(value);
            },
            globalAlpha: 1,
        };
    };

    beforeEach(() => {
        vi.clearAllMocks();
        masterAnalyser = createFakeAnalyser();
        trackAnalyser = createFakeAnalyser();
        writeSpectrum = silentSpectrum;
        frameCallbacks = [];
        cancelledFrameIds = [];
        strokedPaths = [];
        strokedPathOps = [];
        shadowBlurWrites = [];
        fillCalls = 0;
        labelDraws = [];
        stateEvents = [];
        clipRects = [];
        transforms = [];
        originalDevicePixelRatio = window.devicePixelRatio;
        window.devicePixelRatio = 1;
        originalGetContext = HTMLCanvasElement.prototype.getContext;
        // The 2D context is a recording double so the painted spectrum
        // vertices can be observed and compared against the analyser data.
        HTMLCanvasElement.prototype.getContext = (() =>
            createRecordingContext()) as unknown as typeof HTMLCanvasElement.prototype.getContext;
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            frameCallbacks.push(callback);
            return frameCallbacks.length;
        });
        vi.stubGlobal('cancelAnimationFrame', (rafId: number) => {
            cancelledFrameIds.push(rafId);
        });
    });

    afterEach(() => {
        cleanup();
        window.devicePixelRatio = originalDevicePixelRatio;
        HTMLCanvasElement.prototype.getContext = originalGetContext;
        vi.unstubAllGlobals();
    });

    /** Mounts one instance and lets it paint exactly its first frame. */
    const mountFirstFrame = (props: { trackId?: string } = {}) => {
        strokedPaths = [];
        strokedPathOps = [];
        return renderWithTooltip(<SpectrumAnalyzer {...props} />);
    };

    /** The spectrum trace: the stroked path with the most vertices (grid lines are short). */
    const tracePoints = (): Array<{ x: number; y: number }> => {
        const longest = strokedPaths.reduce((best, path) => (path.length > best.length ? path : best), []);
        expect(longest.length).toBeGreaterThan(100);
        return longest;
    };

    /** The spectrum trace preserving moveTo vs lineTo on each vertex. */
    const traceOps = (): PathOp[] => {
        const longest = strokedPathOps.reduce((best, path) => (path.length > best.length ? path : best), []);
        expect(longest.length).toBeGreaterThan(100);
        return longest;
    };

    /** The spectrum vertex painted highest on screen (smallest y). */
    const topmostPoint = (): { x: number; y: number } => {
        return tracePoints().reduce((top, point) => (point.y < top.y ? point : top));
    };

    /** Where a 0 dB bin must land, replicating the component's tilt math. */
    const expectedPeakFor = (hz: number): { x: number; y: number } => {
        const bin = Math.round(hz / HZ_PER_BIN);
        const freq = bin * HZ_PER_BIN;
        const tiltedDb = 3 * Math.log2(Math.max(1, freq / 1000));
        return { x: freqToLogX(freq, WIDTH, NYQUIST_CAP), y: dbToY(tiltedDb, PLOT_HEIGHT) };
    };

    it('should read from the master analyser when no trackId is given', () => {
        mountFirstFrame();

        expect(masterAnalyser.reads).toEqual([BIN_COUNT]);
        expect(trackAnalyser?.reads).toEqual([]);
        expect(getTrackSpectrumAnalyser).not.toHaveBeenCalled();
    });

    it('should read from the track analyser when a trackId is given', () => {
        mountFirstFrame({ trackId: 'track-7' });

        expect(getTrackSpectrumAnalyser).toHaveBeenCalledWith('track-7');
        expect(trackAnalyser?.reads).toEqual([BIN_COUNT]);
        expect(masterAnalyser.reads).toEqual([]);
    });

    it('should fall back to the master analyser when the track has none', () => {
        trackAnalyser = null;

        mountFirstFrame({ trackId: 'track-7' });

        expect(getTrackSpectrumAnalyser).toHaveBeenCalledWith('track-7');
        expect(masterAnalyser.reads).toEqual([BIN_COUNT]);
    });

    it('should feed analyser frequency data into the painted spectrum', () => {
        writeSpectrum = spectrumWithToneAt(1000);
        mountFirstFrame();

        const expected = expectedPeakFor(1000);
        const peak = topmostPoint();
        expect(peak.y).toBeCloseTo(expected.y, 6);
        expect(peak.x).toBeCloseTo(expected.x, 6);
        // The path is not flat: bins away from the tone sit on the noise
        // floor, so the data genuinely modulates the geometry.
        expect(tracePoints().some((point) => point.y > expected.y + 1)).toBe(true);

        // A different spectrum moves the painted peak accordingly.
        writeSpectrum = spectrumWithToneAt(2000);
        const second = expectedPeakFor(2000);
        const { unmount } = mountFirstFrame();
        const secondPeak = topmostPoint();
        expect(secondPeak.y).toBeCloseTo(second.y, 6);
        expect(secondPeak.x).toBeCloseTo(second.x, 6);
        unmount();
    });

    it('draws silent and sub-floor bins at one floor across the frequency axis', () => {
        const lowBin = 10;
        const highBin = 300;
        const belowBin = 600;
        const audibleBin = 700;
        writeSpectrum = (target) => {
            target.fill(Number.NEGATIVE_INFINITY);
            target[lowBin] = METER_FLOOR_DB;
            target[highBin] = METER_FLOOR_DB;
            target[belowBin] = -75;
            target[audibleBin] = -35;
        };
        mountFirstFrame();

        const points = tracePoints();
        const pointAtBin = (bin: number) => {
            const x = freqToLogX(bin * HZ_PER_BIN, WIDTH, NYQUIST_CAP);
            const point = points.find((vertex) => Math.abs(vertex.x - x) < 1e-6);
            if (!point) {
                throw new Error('Expected a spectrum trace vertex for the bin');
            }
            return point;
        };
        const floorY = dbToY(METER_FLOOR_DB, PLOT_HEIGHT);
        for (const bin of [2, lowBin, highBin, belowBin]) {
            expect(pointAtBin(bin).y).toBeCloseTo(floorY, 6);
        }

        const audible = pointAtBin(audibleBin);
        const audibleHz = audibleBin * HZ_PER_BIN;
        const tiltedDb = -35 + 3 * Math.log2(Math.max(1, audibleHz / 1000));
        expect(audible.y).toBeCloseTo(dbToY(tiltedDb, PLOT_HEIGHT), 6);
        expect(audible.y).toBeGreaterThanOrEqual(0);
        expect(audible.y).toBeLessThanOrEqual(PLOT_HEIGHT);
        expect(audible.y).toBeLessThan(floorY);
    });

    it('should never set shadowBlur while drawing', () => {
        mountFirstFrame();

        expect(strokedPaths.length).toBeGreaterThan(0);
        expect(shadowBlurWrites).toEqual([]);
    });

    it('should re-read on scheduled animation frames and stop on unmount', () => {
        const { unmount } = mountFirstFrame();

        expect(frameCallbacks).toHaveLength(1);
        expect(masterAnalyser.reads).toEqual([BIN_COUNT]);

        frameCallbacks[0]?.(0);
        expect(masterAnalyser.reads).toEqual([BIN_COUNT, BIN_COUNT]);
        expect(frameCallbacks).toHaveLength(2);

        frameCallbacks[1]?.(16);
        expect(masterAnalyser.reads).toEqual([BIN_COUNT, BIN_COUNT, BIN_COUNT]);
        expect(frameCallbacks).toHaveLength(3);

        // The pending third tick is the one cancellation must stop.
        unmount();
        expect(cancelledFrameIds).toEqual([3]);
    });

    it('paints the spectrum as a line with no fill under the trace', () => {
        mountFirstFrame();

        expect(fillCalls).toBe(0);
    });

    it('centres each dB label on its grid line, inset from the left edge', () => {
        mountFirstFrame();

        const label = labelDraws.find((draw) => draw.text === '-12');
        expect(label).toBeDefined();
        expect(label?.baseline).toBe('middle');
        expect(label?.x).toBe(SCREEN_INSET_PX);
        expect(label?.y).toBe(Math.round(dbToY(-12, PLOT_HEIGHT)) + 0.5);
    });

    it('draws the -72 dB label at the -72 dB height', () => {
        mountFirstFrame();

        const label = labelDraws.find((draw) => draw.text === '-72');
        expect(label).toBeDefined();
        expect(label?.y).toBe(Math.round(dbToY(-72, PLOT_HEIGHT)) + 0.5);
    });

    it('sizes the backing store to the CSS size times the device ratio, capped at 2', () => {
        window.devicePixelRatio = 3;
        const { container } = mountFirstFrame();

        const canvas = container.querySelector('canvas')!;
        expect(canvas.width).toBe(WIDTH * 2);
        expect(canvas.height).toBe(HEIGHT * 2);
        expect(canvas.style.width).toBe(`${WIDTH}px`);
        expect(canvas.style.height).toBe(`${HEIGHT}px`);
        expect(transforms[0]).toEqual([2, 0, 0, 2, 0, 0]);
    });

    it('lays the canvas out at the CSS size from its first render', () => {
        const { container } = renderWithTooltip(<SpectrumAnalyzer width={200} height={80} />);

        const canvas = container.querySelector('canvas')!;
        expect(canvas.style.width).toBe('200px');
        expect(canvas.style.height).toBe('80px');
    });

    it('sizes the canvas once per effect run and never per frame', () => {
        mountFirstFrame();
        frameCallbacks[0]?.(0);
        frameCallbacks[1]?.(16);

        expect(transforms).toHaveLength(1);
    });

    it('clips the plot and draws the trace inside the clip, restoring the context after', () => {
        mountFirstFrame();

        expect(clipRects).toEqual([[0, 0, WIDTH, PLOT_HEIGHT]]);
        const clipAt = stateEvents.indexOf('clip');
        const restoreAt = stateEvents.indexOf('restore');
        const traceStrokeAt = stateEvents.lastIndexOf('stroke');
        expect(stateEvents.indexOf('save')).toBeLessThan(clipAt);
        expect(clipAt).toBeLessThan(traceStrokeAt);
        expect(traceStrokeAt).toBeLessThan(restoreAt);
    });

    it('keeps the trace within the plot height, so it never enters the label strip', () => {
        mountFirstFrame();

        for (const point of tracePoints()) {
            expect(point.y).toBeGreaterThanOrEqual(0);
            expect(point.y).toBeLessThanOrEqual(PLOT_HEIGHT);
        }
    });

    it('places the frequency labels in a strip one label line below the plot', () => {
        mountFirstFrame();

        const freqLabels = labelDraws.filter((draw) => ['100', '1k', '10k'].includes(draw.text));
        expect(freqLabels).toHaveLength(3);
        for (const label of freqLabels) {
            expect(label.y - LABEL_LINE_PX).toBe(PLOT_HEIGHT);
        }
    });

    it('starts horizontal grid lines at the label gutter and draws no vertical line inside it', () => {
        mountFirstFrame();

        // The grid is the first stroke: drawn before the trace.
        const gridSegments = segmentsOf(strokedPaths[0] ?? []);
        const horizontal = gridSegments.filter(([start, end]) => start.y === end.y);
        const vertical = gridSegments.filter(([start, end]) => start.x === end.x);
        expect(horizontal.length).toBeGreaterThan(0);
        for (const [start, end] of horizontal) {
            expect(start.x).toBe(GRID_GUTTER_PX);
            expect(end.x).toBe(WIDTH);
        }
        for (const [start] of vertical) {
            expect(start.x).toBeGreaterThanOrEqual(GRID_GUTTER_PX);
        }
    });

    it('sets frequency labels SCREEN_INSET_PX above the bottom edge', () => {
        mountFirstFrame();

        const freqLabels = labelDraws.filter((draw) => ['100', '1k', '10k'].includes(draw.text));
        expect(freqLabels).toHaveLength(3);
        for (const label of freqLabels) {
            expect(label.y).toBe(HEIGHT - SCREEN_INSET_PX);
            expect(label.baseline).toBe('bottom');
        }
    });

    it('keeps every dB label inside the canvas and clear of the frequency row', () => {
        mountFirstFrame();

        const dbLabels = labelDraws.filter((draw) => draw.baseline === 'middle');
        expect(dbLabels.length).toBeGreaterThan(0);
        for (const label of dbLabels) {
            expect(label.y - LABEL_LINE_PX / 2).toBeGreaterThanOrEqual(0);
            expect(label.y + LABEL_LINE_PX / 2).toBeLessThanOrEqual(PLOT_HEIGHT);
        }
    });

    it('starts a high-resolution trace with moveTo at 20 Hz interpolated between non-DC bins 1 and 2', () => {
        const highResBins = 2048;
        const hzPerBin = SAMPLE_RATE / 2 / highResBins;
        masterAnalyser = createFakeAnalyser(highResBins);
        writeSpectrum = (target: Float32Array): void => {
            target.fill(-100);
            // Distinct non-DC bins straddling 20 Hz (11.72 Hz and 23.44 Hz), plus a hot DC bin
            // that must never leak into the 20 Hz starting point.
            target[0] = 0;
            target[1] = -60;
            target[2] = -20;
        };

        mountFirstFrame();

        const first = traceOps()[0]!;
        const fraction = (20 - hzPerBin) / hzPerBin;
        const expectedDb = -60 + fraction * (-20 - -60);
        expect(first.op).toBe('moveTo');
        expect(first.x).toBeCloseTo(0, 6);
        expect(first.y).toBeCloseTo(dbToY(expectedDb, PLOT_HEIGHT), 6);
    });

    it('renders a 60 Hz tone peak to the left of 100 Hz at high FFT resolution', () => {
        const highResBins = 2048;
        const hzPerBin = SAMPLE_RATE / 2 / highResBins;
        const toneBin = Math.round(60 / hzPerBin);
        const toneFreq = toneBin * hzPerBin;
        masterAnalyser = createFakeAnalyser(highResBins);
        writeSpectrum = (target: Float32Array): void => {
            target.fill(-100);
            target[toneBin] = 0;
        };

        mountFirstFrame();

        const peak = topmostPoint();
        expect(peak.x).toBeCloseTo(freqToLogX(toneFreq, WIDTH, NYQUIST_CAP), 6);
        expect(peak.x).toBeLessThan(freqToLogX(100, WIDTH, NYQUIST_CAP));
        expect(peak.y).toBeCloseTo(dbToY(0, PLOT_HEIGHT), 6);
    });

    it('starts a coarse trace with moveTo at bin 1 without extrapolating from DC bin 0', () => {
        const coarseBins = 128;
        const hzPerBin = SAMPLE_RATE / 2 / coarseBins;
        masterAnalyser = createFakeAnalyser(coarseBins);
        writeSpectrum = (target: Float32Array): void => {
            target.fill(-100);
            target[0] = 0;
            target[1] = -100;
        };

        mountFirstFrame();

        const first = traceOps()[0]!;
        expect(first.op).toBe('moveTo');
        expect(first.x).toBeCloseTo(freqToLogX(hzPerBin, WIDTH, NYQUIST_CAP), 6);
        expect(first.y).toBeCloseTo(dbToY(-80, PLOT_HEIGHT), 6);
    });

    it('emits no NaN coordinates for non-finite sampleRate or NaN frequency bins', () => {
        const sampleRateMock = vi.mocked(getAudioSampleRate);
        sampleRateMock.mockReturnValueOnce(Number.NaN);
        mountFirstFrame();
        for (const path of strokedPathOps) {
            for (const point of path) {
                expect(Number.isFinite(point.x)).toBe(true);
                expect(Number.isFinite(point.y)).toBe(true);
            }
        }

        const highResBins = 2048;
        masterAnalyser = createFakeAnalyser(highResBins);
        writeSpectrum = (target: Float32Array): void => {
            target.fill(-100);
            target[1] = Number.NaN;
            target[2] = Number.NaN;
            target[5] = Number.NaN;
        };
        mountFirstFrame();
        for (const point of traceOps()) {
            expect(Number.isFinite(point.x)).toBe(true);
            expect(Number.isFinite(point.y)).toBe(true);
        }
    });
});
