import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CLIP_COLOR_PRESETS, TRACK_COLOR_PRESETS } from '#/components/daw/colorPresets';
import { type Clip, type ClipGainEnvelope } from '#/modules/Arrangement/stores';
import { getCachedAudioBufferWaveformPeaks } from '#/modules/AudioEngine/useCases';
import { contrastRatio, readThemeToken, type Theme } from '#/styles/testing/themeTokens';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';
import { parseCssColor } from '#/utils/UI/signalInk';

import { buildWaveformTimeline } from '../../../helpers/waveformTimeline';
import { buildWaveformPalette, type WaveformTokens } from '../waveformPalette';
import { drawWaveform } from '../waveformRenderer';
import { type WaveformScene } from '../waveformScene';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getCachedAudioBufferWaveformPeaks: vi.fn(),
}));

const SANS_LIST = "'Made Up Sans', sans-serif";

type UnshippedTokens = Pick<
    WaveformTokens,
    'row' | 'rowShaded' | 'lineBar' | 'lineBeat' | 'noteInk' | 'ink' | 'ruler'
>;

// The stylesheet does not declare these yet.
const UNSHIPPED_TOKENS: Record<Theme, UnshippedTokens> = {
    dark: {
        row: '#141210',
        rowShaded: '#060505',
        lineBar: 'rgba(255, 240, 218, 0.24)',
        lineBeat: 'rgba(255, 240, 218, 0.09)',
        noteInk: '#fff0d6',
        ink: '#f0ece7',
        ruler: '#080707',
    },
    light: {
        row: '#cec9c2',
        rowShaded: '#c1bbb3',
        lineBar: 'rgba(58, 46, 34, 0.34)',
        lineBeat: 'rgba(58, 46, 34, 0.14)',
        noteInk: '#2a1a0e',
        ink: '#26221f',
        ruler: '#c5c0b8',
    },
};

const tokensOf = (theme: Theme): WaveformTokens => ({
    ...UNSHIPPED_TOKENS[theme],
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
    const channels = [red, green, blue].map((channel) => Math.round(channel * 255).toString(16).padStart(2, '0'));
    return `#${channels.join('')}`;
};

type FilledShape = { color: string; top: number; points: [number, number][] };

// Records, for every fill, its colour and the outline traced for it.
const recordingCanvas = (): {
    canvas: HTMLCanvasElement;
    fills: FilledShape[];
    strokes: { color: string; points: [number, number][] }[];
    fonts: string[];
    texts: string[];
    rects: { color: string; box: number[]; textsBefore: number }[];
} => {
    const fills: FilledShape[] = [];
    const strokes: { color: string; points: [number, number][] }[] = [];
    const fonts: string[] = [];
    const texts: string[] = [];
    const rects: { color: string; box: number[]; textsBefore: number }[] = [];
    let points: [number, number][] = [];
    const context = {
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        textAlign: 'left',
        font: '',
        setTransform: vi.fn(),
        clearRect: vi.fn(),
        fillRect: (x: number, y: number, width: number, height: number) => {
            rects.push({ color: context.fillStyle, box: [x, y, width, height], textsBefore: texts.length });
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
        arc: vi.fn(),
        stroke: () => {
            strokes.push({ color: context.strokeStyle, points });
        },
        fill: () => {
            const top = Math.min(...points.map(([, y]) => y));
            fills.push({ color: context.fillStyle, top, points });
        },
        fillText: (text: string) => {
            fonts.push(context.font);
            texts.push(text);
        },
        measureText: () => ({ width: 30 }),
    };
    const canvas = document.createElement('canvas');
    Object.defineProperty(canvas, 'getContext', { value: () => context });
    return { canvas, fills, strokes, fonts, texts, rects };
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
        audio: { bufferId: 'buffer', lengthSamples: sourceSeconds * 48_000, sampleRate: 48_000, samplesPerBeat: 24_000 },
        envelope,
        warpState,
        color: '#5a9673',
        formatPosition: () => '1.1.1',
    };
};

const FRAME = { width: 160, height: 219, leftBeat: 0, beatWidth: 40 };

// The wave is 154 tall below the 18 ruler: middle 95, a full peak reaching 0.8 of half.
const MIDDLE = 95;
const HALF_LEVEL = 61.6;

const drawScene = (scene: WaveformScene) => {
    const recording = recordingCanvas();
    drawWaveform({ canvas: recording.canvas, devicePixelRatio: 1, frame: FRAME, scene });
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

    const drawMarkers = (beats: number[], leftBeat = 0) => {
        const scene = sceneFor(audioClip());
        const recording = recordingCanvas();
        drawWaveform({
            canvas: recording.canvas,
            devicePixelRatio: 1,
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

    it('labels the same markers at another scroll position', () => {
        expect(drawMarkers([1, 1.5, 2.8]).texts).toEqual(['b1.5', 'b2.8']);
        expect(drawMarkers([1, 1.5, 2.8], 1.2).texts).toEqual(['b1.5', 'b2.8']);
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

        drawWaveform({
            canvas: recording.canvas,
            devicePixelRatio: 1,
            frame: { ...FRAME, leftBeat: 22 },
            scene,
        });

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

        drawWaveform({ canvas, devicePixelRatio: 1, frame: FRAME, scene });
        drawWaveform({ canvas, devicePixelRatio: 1, frame: { ...FRAME, leftBeat: 1 }, scene });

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

        const { strokes, palette } = drawScene(sceneFor(audioClip({ fadeInBeats: 2 }), envelope));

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
});

describe('waveform colours', () => {
    const stockColors = [...TRACK_COLOR_PRESETS, ...CLIP_COLOR_PRESETS];

    it.each(stockColors)('keeps the wave of %s readable on its row in both themes', (color) => {
        const dark = buildWaveformPalette(color, DARK);
        const light = buildWaveformPalette(color, LIGHT);

        expect(contrastRatio(hex(dark.wave), DARK.row)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(hex(light.wave), LIGHT.row)).toBeGreaterThanOrEqual(3);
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
