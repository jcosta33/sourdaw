import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CLIP_COLOR_PRESETS, TRACK_COLOR_PRESETS } from '#/components/daw/colorPresets';
import { type Clip, type ClipGainEnvelope } from '#/modules/Arrangement/stores';
import { getCachedAudioBufferWaveformPeaks } from '#/modules/AudioEngine/useCases';
import { contrastRatio } from '#/styles/testing/themeTokens';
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

const DARK: WaveformTokens = {
    row: '#141210',
    rowShaded: '#060505',
    lineBar: 'rgba(255, 240, 218, 0.24)',
    lineBeat: 'rgba(255, 240, 218, 0.09)',
    lane: '#0a0908',
    noteInk: '#fff0d6',
    ink: '#f0ece7',
    ruler: '#080707',
    gap: '#000000',
    restShare: '30%',
};

const LIGHT: WaveformTokens = {
    ...DARK,
    row: '#cec9c2',
    rowShaded: '#c1bbb3',
    noteInk: '#2a1a0e',
    ink: '#26221f',
    restShare: '32%',
};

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
const recordingCanvas = (): { canvas: HTMLCanvasElement; fills: FilledShape[]; fonts: string[] } => {
    const fills: FilledShape[] = [];
    const fonts: string[] = [];
    let points: [number, number][] = [];
    const context = {
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        textAlign: 'left',
        font: '',
        scale: vi.fn(),
        fillRect: vi.fn(),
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
        stroke: vi.fn(),
        fill: () => {
            const top = Math.min(...points.map(([, y]) => y));
            fills.push({ color: context.fillStyle, top, points });
        },
        fillText: () => {
            fonts.push(context.font);
        },
        measureText: () => ({ width: 30 }),
    };
    const canvas = document.createElement('canvas');
    Object.defineProperty(canvas, 'getContext', { value: () => context });
    return { canvas, fills, fonts };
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

const sceneFor = (clip: Clip, envelope?: ClipGainEnvelope): WaveformScene => {
    const warpState = { enabled: false, markers: [], stretchMode: 'repitch' as const, originalTempo: null };
    return {
        timeline: buildWaveformTimeline({
            clip,
            warpState,
            sourceDurationSeconds: 2,
            clock: { tempo: 120, changes: [] },
        }),
        clip,
        audio: { bufferId: 'buffer', lengthSamples: 96_000, sampleRate: 48_000, samplesPerBeat: 24_000 },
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

        const { fonts } = drawScene({
            ...scene,
            warpState: { ...scene.warpState, enabled: true, markers: [{ id: 'm', originalBeat: 1, warpedBeat: 1 }] },
        });

        expect(fonts).toEqual([`500 11px ${SANS_LIST}`]);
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

describe('waveform colours', () => {
    const stockColors = [...TRACK_COLOR_PRESETS, ...CLIP_COLOR_PRESETS];

    it.each(stockColors)('keeps the wave of %s readable on its row in both themes', (color) => {
        const dark = buildWaveformPalette(color, DARK);
        const light = buildWaveformPalette(color, LIGHT);

        expect(contrastRatio(hex(dark.wave), DARK.row)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(hex(light.wave), LIGHT.row)).toBeGreaterThanOrEqual(3);
    });

    it.each([
        ['dark', DARK, '#c4bfb9', '#0f0e0d'],
        ['light', LIGHT, '#4c4540', '#c5c0b8'],
    ])('keeps marker and rail labels readable in the %s theme', (_theme, tokens, railText, rail) => {
        const palette = buildWaveformPalette('#5a9673', tokens);

        expect(contrastRatio(hex(palette.label), tokens.row)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(railText, rail)).toBeGreaterThanOrEqual(4.5);
    });
});
