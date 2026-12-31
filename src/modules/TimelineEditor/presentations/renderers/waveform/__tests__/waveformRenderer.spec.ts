import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CLIP_COLOR_PRESETS, TRACK_COLOR_PRESETS } from '#/components/daw/colorPresets';
import { type Clip, type ClipGainEnvelope } from '#/modules/Arrangement/stores';
import { getCachedAudioBufferWaveformPeaks } from '#/modules/AudioEngine/useCases';
import { contrastRatio, mix, readThemeToken, type Theme } from '#/styles/testing/themeTokens';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';
import { parseCssColor } from '#/utils/UI/signalInk';

import { RULER_HEIGHT } from '../../../helpers/pianoRollConstants';
import { buildWaveformTimeline } from '../../../helpers/waveformTimeline';
import { buildWaveformPalette, type WaveformTokens } from '../waveformPalette';
import { drawWaveform } from '../waveformRenderer';
import { type WaveformScene } from '../waveformScene';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getCachedAudioBufferWaveformPeaks: vi.fn(),
}));

const SANS_LIST = "'Made Up Sans', sans-serif";

const tokensOf = (theme: Theme): WaveformTokens => ({
    row: readThemeToken(theme, '--color-piano-roll-row'),
    rowShaded: readThemeToken(theme, '--color-piano-roll-row-shaded'),
    lineBar: readThemeToken(theme, '--color-piano-roll-line-bar'),
    lineBeat: readThemeToken(theme, '--color-piano-roll-line-beat'),
    noteInk: readThemeToken(theme, '--color-piano-roll-note-ink'),
    ink: readThemeToken(theme, '--color-piano-roll-ink'),
    lane: readThemeToken(theme, '--color-piano-roll-lane'),
    gap: readThemeToken(theme, '--color-piano-roll-gap'),
    restShare: readThemeToken(theme, '--waveform-rest-share'),
});

const DARK = tokensOf('dark');
const LIGHT = tokensOf('light');

const hex = (color: string): string => {
    const parsed = parseCssColor(color);
    if (!parsed) {
        throw new Error(`unreadable colour ${color}`);
    }
    const [red, green, blue] = parsed;
    const channels = [red, green, blue].map((channel) =>
        Math.round(channel * 255)
            .toString(16)
            .padStart(2, '0')
    );
    return `#${channels.join('')}`;
};

type FilledShape = { color: string; top: number; points: [number, number][] };

// Records, for every fill, its colour and the outline traced for it. Rects and texts are in canvas
// coordinates; texts inside the ruler are kept apart from the marker labels below it.
const recordingCanvas = (): {
    canvas: HTMLCanvasElement;
    fills: FilledShape[];
    strokes: { color: string; points: [number, number][] }[];
    fonts: string[];
    texts: string[];
    rulerTexts: { text: string; x: number }[];
    rects: { color: string; box: number[]; textsBefore: number }[];
    arcs: [number, number][];
} => {
    const arcs: [number, number][] = [];
    const fills: FilledShape[] = [];
    const strokes: { color: string; points: [number, number][] }[] = [];
    const fonts: string[] = [];
    const texts: string[] = [];
    const rulerTexts: { text: string; x: number }[] = [];
    const rects: { color: string; box: number[]; textsBefore: number }[] = [];
    let points: [number, number][] = [];
    let shift = 0;
    const savedShifts: number[] = [];
    const context = {
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        textAlign: 'left',
        font: '',
        setTransform: vi.fn(),
        clearRect: vi.fn(),
        save: () => {
            savedShifts.push(shift);
        },
        translate: (x: number) => {
            shift += x;
        },
        restore: () => {
            shift = savedShifts.pop() ?? 0;
        },
        fillRect: (x: number, y: number, width: number, height: number) => {
            rects.push({ color: context.fillStyle, box: [x + shift, y, width, height], textsBefore: texts.length });
        },
        beginPath: () => {
            points = [];
        },
        moveTo: (x: number, y: number) => {
            points.push([x, y]);
        },
        lineTo: (x: number, y: number) => {
            points.push([x, y]);
        },
        closePath: vi.fn(),
        arc: (x: number, y: number) => {
            arcs.push([x, y]);
        },
        stroke: () => {
            strokes.push({ color: context.strokeStyle, points });
        },
        fill: () => {
            const top = Math.min(...points.map(([, y]) => y));
            fills.push({ color: context.fillStyle, top, points });
        },
        fillText: (text: string, x: number, y: number) => {
            if (y < RULER_HEIGHT) {
                rulerTexts.push({ text, x: x + shift });
                return;
            }
            fonts.push(context.font);
            texts.push(text);
        },
        measureText: () => ({ width: 30 }),
    };
    const canvas = document.createElement('canvas');
    Object.defineProperty(canvas, 'getContext', { value: () => context });
    return { canvas, fills, strokes, fonts, texts, rulerTexts, rects, arcs };
};

const audioClip = (overrides: Partial<Clip> = {}): Clip => ({
    id: 'clip-1',
    trackId: 'track-1',
    name: 'Clip',
    startBeat: 0,
    endBeat: 4,
    type: 'audio',
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '#000',
    locked: false,
    muted: false,
    ...overrides,
});

const sceneFor = (clip: Clip, envelope?: ClipGainEnvelope, sourceSeconds = 2): WaveformScene => {
    const warpState = { enabled: false, markers: [], stretchMode: 'repitch' as const, originalTempo: null };
    return {
        timeline: buildWaveformTimeline({
            clip,
            warpState,
            sourceDurationSeconds: sourceSeconds,
            clock: { tempo: 120, changes: [] },
        }),
        clip,
        audio: {
            bufferId: 'buffer',
            lengthSamples: sourceSeconds * 48_000,
            sampleRate: 48_000,
            samplesPerBeat: 24_000,
        },
        envelope,
        warpState,
        color: '#5a9673',
        formatPosition: () => '1.1.1',
    };
};

const FRAME = { width: 160, height: 219, leftBeat: 0, beatWidth: 40, devicePixelRatio: 1 };

// The wave is 154 tall below the 18 ruler: middle 95, a full peak reaching 0.8 of half.
const MIDDLE = 95;
const HALF_LEVEL = 61.6;

const drawScene = (scene: WaveformScene) => {
    const recording = recordingCanvas();
    drawWaveform({ canvas: recording.canvas, frame: FRAME, scene });
    const palette = buildWaveformPalette(scene.color, DARK);
    const topAt = (color: string, x: number): number | undefined =>
        recording.fills.find((fill) => fill.color === color)?.points.find((point) => point[0] === x)?.[1];
    return { ...recording, palette, topAt };
};

describe('drawWaveform', () => {
    beforeEach(() => {
        resetResolvedTokenCache();
        vi.mocked(getCachedAudioBufferWaveformPeaks).mockImplementation(({ numBins }) =>
            new Float32Array(numBins).fill(1)
        );
    });

    afterEach(() => {
        document.documentElement.style.removeProperty('--font-sans');
        resetResolvedTokenCache();
    });

    it('draws marker labels in the app sans font at its size weight', () => {
        document.documentElement.style.setProperty('--font-sans', SANS_LIST);
        resetResolvedTokenCache();
        const scene = sceneFor(audioClip());

        const { fonts, rects } = drawScene({
            ...scene,
            warpState: { ...scene.warpState, enabled: true, markers: [{ id: 'm', originalBeat: 1, warpedBeat: 1 }] },
        });

        expect(fonts).toEqual([`500 11px ${SANS_LIST}`]);
        // A ground just larger than the 30 wide label at x 45, over the wave's lower edge at 172, painted before it.
        expect(rects).toContainEqual({ color: DARK.row, box: [44, 158, 32, 12], textsBefore: 0 });
    });

    const drawMarkers = (beats: number[], leftBeat = 0, clip = audioClip(), sourceSeconds = 2) => {
        const scene = sceneFor(clip, undefined, sourceSeconds);
        const recording = recordingCanvas();
        drawWaveform({
            canvas: recording.canvas,
            frame: { ...FRAME, leftBeat },
            scene: {
                ...scene,
                warpState: {
                    ...scene.warpState,
                    enabled: true,
                    markers: beats.map((beat) => ({ id: `m${beat}`, originalBeat: beat, warpedBeat: beat })),
                },
                formatPosition: (beat) => `b${beat}`,
            },
        });
        return recording;
    };

    // At 40 a beat, a 30 wide label needs 39 to the next line.
    it('labels a marker only when its text fits before the next marker', () => {
        expect(drawMarkers([1, 1.5]).texts).toEqual(['b1.5']);
        expect(drawMarkers([1, 1]).texts).toEqual(['b1']);
    });

    it('leaves a marker just before the clip end unlabelled', () => {
        expect(drawMarkers([2, 3.8]).texts).toEqual(['b2']);
    });

    // Scrolled 48 pixels, the marker at beat 1 stands left of the view with its label reaching in, and the
    // marker that suppresses the one at 4.5 stands just right of the view.
    it('labels the same markers at another scroll position', () => {
        const longClip = audioClip({ endBeat: 16 });

        expect(drawMarkers([1, 4.5, 5.3], 0, longClip, 8).texts).toEqual(['b1', 'b5.3']);
        expect(drawMarkers([1, 4.5, 5.3], 1.2, longClip, 8).texts).toEqual(['b1', 'b5.3']);
    });

    // The clip starts at x = 40 and the file at beat 0; a label's ground starts 4 right of its marker.
    it('keeps the label of a marker whose ground starts right of the clip edge', () => {
        const trimmed = audioClip({ startBeat: 1, audioOffsetSeconds: 0.5 });

        const { texts, rects } = drawMarkers([0.95], 0, trimmed);

        expect(texts).toEqual(['b0.95']);
        expect(rects).toContainEqual({ color: DARK.row, box: [expect.closeTo(42), 158, 32, 12], textsBefore: 0 });
        expect(drawMarkers([0.8], 0, trimmed).texts).toEqual([]);
    });

    // One second trimmed is two beats, so file beat 0 sits at song beat -2 and file beat 2 at beat 0.
    const headTrimmed = audioClip({ audioOffsetSeconds: 1 });

    it('writes no position before the first beat of the song and keeps the flag there', () => {
        const { texts, strokes } = drawMarkers([0, 2], -3, headTrimmed);

        expect(texts).toEqual(['b0']);
        expect(strokes.filter((stroke) => stroke.points.length === 3)).toHaveLength(2);
    });

    it('writes nothing for a moved marker that was before the first beat of the song', () => {
        const scene = sceneFor(headTrimmed);
        const { canvas, texts, strokes } = recordingCanvas();

        drawWaveform({
            canvas,
            frame: { ...FRAME, leftBeat: -3 },
            scene: {
                ...scene,
                warpState: {
                    ...scene.warpState,
                    enabled: true,
                    markers: [{ id: 'm', originalBeat: 0, warpedBeat: 3 }],
                },
                formatPosition: (beat) => `b${beat}`,
            },
        });

        expect(texts).toEqual([]);
        expect(strokes.filter((stroke) => stroke.points.length === 3)).toHaveLength(1);
    });

    it('outlines each flag in the row colour', () => {
        const { strokes } = drawMarkers([1]);

        expect(strokes).toContainEqual({
            color: DARK.row,
            points: [
                [35.5, 18],
                [44.5, 18],
                [40, 24.5],
            ],
        });
    });

    it('scales the bright wave by clip gain and fades while the recording stays dim at full height', () => {
        const scene = sceneFor(audioClip({ gain: 0.5, fadeInBeats: 2 }));

        const { topAt, palette } = drawScene(scene);

        // Each point ends the half-pixel column that starts before it.
        expect(topAt(palette.wave, 40.5)).toBeCloseTo(MIDDLE - HALF_LEVEL * 0.25);
        expect(topAt(palette.wave, 120.5)).toBeCloseTo(MIDDLE - HALF_LEVEL * 0.5);
        expect(topAt(palette.dimInside, 40.5)).toBeCloseTo(MIDDLE - HALF_LEVEL);
    });

    it('scales the bright wave by an enabled gain envelope and ignores a disabled one', () => {
        const envelope: ClipGainEnvelope = {
            clipId: 'clip-1',
            enabled: true,
            points: [{ id: 'p', beatOffset: 0, gainDb: -20 }],
        };

        const shaped = drawScene(sceneFor(audioClip(), envelope));
        const flat = drawScene(sceneFor(audioClip(), { ...envelope, enabled: false }));

        expect(shaped.topAt(shaped.palette.wave, 40)).toBeCloseTo(MIDDLE - HALF_LEVEL * 0.1);
        expect(flat.topAt(flat.palette.wave, 40)).toBeCloseTo(MIDDLE - HALF_LEVEL);
    });
});

describe('drawWaveform detail', () => {
    afterEach(() => {
        resetResolvedTokenCache();
    });

    it('reads each column from the peaks of its own source position after a long scroll', () => {
        // Each beat of source has its own level, so a read from a wrong tile or bin shows.
        const levelOfBeat = (beat: number): number => (1 + (beat % 5)) / 10;
        vi.mocked(getCachedAudioBufferWaveformPeaks).mockImplementation(({ numBins, startSample = 0, endSample = 0 }) =>
            Float32Array.from({ length: numBins }, (_, bin) =>
                levelOfBeat(Math.floor((startSample + (bin * (endSample - startSample)) / numBins) / 24_000))
            )
        );
        const recording = recordingCanvas();
        const scene = sceneFor(audioClip({ endBeat: 24 }), undefined, 12);

        drawWaveform({ canvas: recording.canvas, frame: { ...FRAME, leftBeat: 22 }, scene });

        const wave = buildWaveformPalette(scene.color, DARK).wave;
        const topAt = (x: number) =>
            recording.fills.find((fill) => fill.color === wave)?.points.find((point) => point[0] === x)?.[1];
        expect(topAt(20.5)).toBeCloseTo(MIDDLE - HALF_LEVEL * levelOfBeat(22));
        expect(topAt(60.5)).toBeCloseTo(MIDDLE - HALF_LEVEL * levelOfBeat(23));
    });

    it('dims the recording outside the clip further than inside it', () => {
        vi.mocked(getCachedAudioBufferWaveformPeaks).mockImplementation(({ numBins }) =>
            new Float32Array(numBins).fill(1)
        );

        const { fills, palette, topAt } = drawScene(
            sceneFor(audioClip({ startBeat: 1, endBeat: 3, audioOffsetSeconds: 0.5 }))
        );

        const outsideXs = fills.find((fill) => fill.color === palette.dimOutside)?.points.map(([x]) => x) ?? [];
        // Against black, the darker of the two has the lower contrast.
        expect(contrastRatio(hex(palette.dimOutside), '#000000')).toBeLessThan(
            contrastRatio(hex(palette.dimInside), '#000000')
        );
        expect(topAt(palette.dimOutside, 20.5)).toBeCloseTo(MIDDLE - HALF_LEVEL);
        expect(topAt(palette.dimInside, 60.5)).toBeCloseTo(MIDDLE - HALF_LEVEL);
        expect(outsideXs).not.toContain(60.5);
    });

    it('lets a boost rise above full level and stops it at the top of the wave', () => {
        vi.mocked(getCachedAudioBufferWaveformPeaks).mockImplementation(({ numBins }) =>
            new Float32Array(numBins).fill(1)
        );

        const some = drawScene(sceneFor(audioClip({ gain: 1.2 })));
        const much = drawScene(sceneFor(audioClip({ gain: 4 })));

        expect(some.topAt(some.palette.wave, 40)).toBeCloseTo(MIDDLE - HALF_LEVEL * 1.2);
        expect(much.topAt(much.palette.wave, 40)).toBeCloseTo(18);
    });

    it('draws no grid line before the song begins', () => {
        vi.mocked(getCachedAudioBufferWaveformPeaks).mockImplementation(({ numBins }) => new Float32Array(numBins));
        const recording = recordingCanvas();

        drawWaveform({ canvas: recording.canvas, frame: { ...FRAME, leftBeat: -2 }, scene: sceneFor(audioClip()) });

        // Only the wave's own grid lines are 154 tall from 18 down; beat 0 stands at x 80.
        const gridXs = recording.rects.filter(({ box }) => box[1] === 18 && box[3] === 154).map(({ box }) => box[0]);
        expect(gridXs).toEqual([80, 120, 160]);
    });

    it('resizes the canvas only when its size changes', () => {
        const { canvas } = recordingCanvas();
        const resized = vi.fn();
        let width = 0;
        Object.defineProperty(canvas, 'width', {
            get: () => width,
            set: (value: number) => {
                width = value;
                resized(value);
            },
        });
        const scene = sceneFor(audioClip());

        drawWaveform({ canvas, frame: FRAME, scene });
        drawWaveform({ canvas, frame: { ...FRAME, leftBeat: 1 }, scene });

        expect(resized).toHaveBeenCalledTimes(1);
    });

    it('draws the fade lines and the envelope in the gain strip', () => {
        vi.mocked(getCachedAudioBufferWaveformPeaks).mockImplementation(({ numBins }) =>
            new Float32Array(numBins).fill(1)
        );
        const envelope: ClipGainEnvelope = {
            clipId: 'clip-1',
            enabled: true,
            points: [{ id: 'p', beatOffset: 0, gainDb: -5 }],
        };

        const { strokes, arcs, palette } = drawScene(sceneFor(audioClip({ fadeInBeats: 2 }), envelope));

        expect(arcs).toEqual([[0, 202]]);

        const fadeLines = strokes.filter((stroke) => stroke.color === palette.fade).map((stroke) => stroke.points);
        expect(fadeLines).toEqual([
            [
                [0, MIDDLE],
                [80, expect.closeTo(MIDDLE - HALF_LEVEL)],
            ],
            [
                [0, MIDDLE],
                [80, expect.closeTo(MIDDLE + HALF_LEVEL)],
            ],
        ]);
        // The strip starts at 172 with 0 dB 14 below, and a decibel is 3.2 tall.
        const curve = strokes.find((stroke) => stroke.color === palette.wave)?.points;
        expect(curve?.at(-1)).toEqual([160, 202]);
    });

    it('keeps the slope of a gain line that falls out of the strip', () => {
        vi.mocked(getCachedAudioBufferWaveformPeaks).mockImplementation(({ numBins }) =>
            new Float32Array(numBins).fill(1)
        );
        const envelope: ClipGainEnvelope = {
            clipId: 'clip-1',
            enabled: true,
            points: [
                { id: 'a', beatOffset: 0, gainDb: 0 },
                { id: 'b', beatOffset: 4, gainDb: -40 },
            ],
        };

        const { strokes, arcs, palette } = drawScene(sceneFor(audioClip(), envelope));

        const curve = strokes.find((stroke) => stroke.color === palette.wave);
        // The floor is at 219. The line reaches it just past beat 1, at x 41.25, and runs along it.
        expect(curve?.points).toEqual([
            [0, 186],
            [0, 186],
            [0, 186],
            [41.25, 219],
            [160, 219],
            [160, 219],
        ]);
        // The point below the strip still shows at its floor.
        expect(arcs).toEqual([
            [0, 186],
            [160, 219],
        ]);
    });

    it('runs a gain line that lies wholly below the strip along its floor', () => {
        const envelope: ClipGainEnvelope = {
            clipId: 'clip-1',
            enabled: true,
            points: [{ id: 'a', beatOffset: 0, gainDb: -20 }],
        };

        const { strokes, arcs, palette } = drawScene(sceneFor(audioClip(), envelope));

        expect(strokes.find((stroke) => stroke.color === palette.wave)?.points).toEqual([
            [0, 219],
            [0, 219],
            [0, 219],
            [160, 219],
        ]);
        expect(arcs).toEqual([[0, 219]]);
    });

    // Quiet on purpose: the line only says that nothing is shaped.
    it('paints a flat line at 0 dB in the dim colour, with no points, while the envelope is off', () => {
        const envelope: ClipGainEnvelope = {
            clipId: 'clip-1',
            enabled: false,
            points: [{ id: 'p', beatOffset: 0, gainDb: -5 }],
        };

        const { strokes, arcs, palette } = drawScene(sceneFor(audioClip(), envelope));

        // 0 dB lies 14 below the top of the strip at 172.
        expect(strokes).toEqual([
            {
                color: palette.dimInside,
                points: [
                    [0, 186],
                    [160, 186],
                ],
            },
        ]);
        expect(arcs).toEqual([]);
    });
});

describe('drawWaveform without audio', () => {
    it('paints nothing wave-like', () => {
        const scene = sceneFor(audioClip());
        const recording = recordingCanvas();

        drawWaveform({
            canvas: recording.canvas,
            frame: FRAME,
            scene: {
                ...scene,
                audio: null,
                timeline: buildWaveformTimeline({
                    clip: scene.clip,
                    warpState: scene.warpState,
                    sourceDurationSeconds: null,
                    clock: { tempo: 120, changes: [] },
                }),
            },
        });

        expect(recording.fills).toEqual([]);
        expect(recording.strokes).toEqual([]);

        // With no recording there is no clip window either, so the ground is that of an empty editor.
        const empty = recordingCanvas();
        drawWaveform({
            canvas: empty.canvas,
            frame: FRAME,
            scene: {
                ...scene,
                clip: null,
                audio: null,
                timeline: buildWaveformTimeline({
                    clip: null,
                    warpState: scene.warpState,
                    sourceDurationSeconds: null,
                    clock: { tempo: 120, changes: [] },
                }),
            },
        });
        expect(recording.rects).toEqual(empty.rects);
    });
});

describe('drawWaveform ruler', () => {
    beforeEach(() => {
        vi.mocked(getCachedAudioBufferWaveformPeaks).mockImplementation(({ numBins }) => new Float32Array(numBins));
    });

    const drawFrom = (leftBeat: number, clip: Clip, sourceSeconds: number) => {
        const recording = recordingCanvas();
        const scene = sceneFor(clip, undefined, sourceSeconds);
        drawWaveform({ canvas: recording.canvas, frame: { ...FRAME, leftBeat }, scene });
        return recording;
    };

    it('numbers the bars of the song over a clip in its middle', () => {
        const { rulerTexts } = drawFrom(64, audioClip({ startBeat: 64, endBeat: 80 }), 8);

        expect(rulerTexts).toEqual([
            { text: '17', x: 4 },
            { text: '18', x: 164 },
        ]);
    });

    it('starts the numbers at bar 1 in a view that begins before the song', () => {
        const { rulerTexts } = drawFrom(-2, audioClip(), 2);

        expect(rulerTexts).toEqual([{ text: '1', x: 84 }]);
    });

    it('puts each grid line on the device pixel of its ruler tick', () => {
        // Neither the left edge nor any beat falls on a whole device pixel at this width and ratio.
        const frame = { ...FRAME, leftBeat: 2.013, beatWidth: 37.3, devicePixelRatio: 1.5 };
        const { canvas, rects } = recordingCanvas();

        drawWaveform({ canvas, frame, scene: sceneFor(audioClip({ endBeat: 16 }), undefined, 8) });

        // A time line is two device pixels wide at this ratio. The wave is 154 tall; ticks stand in the ruler.
        const lines = rects.filter(({ box }) => box[2] === 2 / 1.5);
        const gridXs = lines.filter(({ box }) => box[3] === 154).map(({ box }) => box[0] ?? Number.NaN);
        const tickXs = lines.filter(({ box }) => (box[1] ?? 0) < RULER_HEIGHT).map(({ box }) => box[0]);
        expect(gridXs.length).toBeGreaterThanOrEqual(4);
        expect(tickXs).toEqual(expect.arrayContaining(gridXs));
        for (const x of gridXs) {
            expect(Math.abs(x * 1.5 - Math.round(x * 1.5))).toBeLessThan(1e-6);
        }
    });
});

describe('waveform colours', () => {
    const stockColors = [...TRACK_COLOR_PRESETS, ...CLIP_COLOR_PRESETS];

    it.each(stockColors)('keeps the wave of %s readable on its row in both themes', (color) => {
        const dark = buildWaveformPalette(color, DARK);
        const light = buildWaveformPalette(color, LIGHT);

        expect(contrastRatio(hex(dark.wave), DARK.row)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(hex(light.wave), LIGHT.row)).toBeGreaterThanOrEqual(3);
    });

    it.each(stockColors)('keeps the gain line and points of %s clear of the lane in both themes', (color) => {
        const dark = buildWaveformPalette(color, DARK);
        const light = buildWaveformPalette(color, LIGHT);

        expect(contrastRatio(hex(dark.wave), DARK.lane)).toBeGreaterThanOrEqual(3);
        expect(contrastRatio(hex(light.wave), LIGHT.lane)).toBeGreaterThanOrEqual(3);
    });

    it.each([
        ['dark', DARK],
        ['light', LIGHT],
    ] as const)('keeps the drop sentence readable on both rows in the %s theme', (theme, tokens) => {
        const text = readThemeToken(theme, '--color-text-primary');
        const chosen = readThemeToken(theme, '--color-choice-fill');
        const fill = hex(chosen);
        const alpha = parseCssColor(chosen)?.[3] ?? Number.NaN;

        for (const row of [tokens.row, tokens.rowShaded]) {
            expect(contrastRatio(text, row)).toBeGreaterThanOrEqual(4.5);
            // A dragged file lays the chosen fill over the row.
            expect(contrastRatio(text, mix(fill, row, alpha))).toBeGreaterThanOrEqual(4.5);
        }
    });

    it.each([
        ['dark', DARK],
        ['light', LIGHT],
    ] as const)('keeps marker and rail labels readable in the %s theme', (theme, tokens) => {
        const palette = buildWaveformPalette('#5a9673', tokens);
        const railText = readThemeToken(theme, '--color-text-secondary');
        const rail = readThemeToken(theme, '--color-piano-roll-rail');

        expect(contrastRatio(hex(palette.label), tokens.row)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(hex(palette.label), tokens.rowShaded)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(railText, rail)).toBeGreaterThanOrEqual(4.5);
    });
});
