import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CLIP_COLOR_PRESETS, TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { clampRgba, parseCssColor, separationOklab, type Rgba } from '#/utils/UI/signalInk';

import { applyShippedTheme, removeShippedTheme } from '../../../__tests__/timelineThemeTokens';
import { SECTION_COLORS, TRACK_COLOR_PALETTE } from '../../../models/ColorPalette';
import { resolveMidiClipFrame } from '../../../models/InlineMidiGeometry';
import { type ClipRenderModel, type TimelineRenderModel } from '../../../models/TimelineRenderModel';
import { clipBodySpan, generatingBodyAlpha, waveformGeometry } from '../clipAppearance';
import { drawClip } from '../clipDrawing';
import { readTimelinePalette } from '../timelinePalette';

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCachedAudioBuffer: ({ bufferId }: { bufferId: string }) =>
        bufferId === 'loading' ? null : { sampleRate: 48_000, length: 480_000 },
    getCachedAudioBufferWaveformPeaks: ({ numBins }: { numBins: number }) => new Float32Array(numBins).fill(0.6),
}));

describe('waveformGeometry', () => {
    // Rows at y 100. The area runs from 18 px under the clip's top to 3 px over its bottom.
    it.each([
        { trackHeight: 80, midY: 146.5, amplitude: 27.5 },
        { trackHeight: 40, midY: 126.5, amplitude: 7.5 },
        { trackHeight: 30, midY: 121.5, amplitude: 2.5 },
    ])('reaches the note area of a track row of $trackHeight', ({ trackHeight, midY, amplitude }) => {
        expect(waveformGeometry(100, trackHeight, 1)).toEqual({ midY, amplitude });
        expect(waveformGeometry(200, trackHeight * 2, 2)).toEqual({ midY: midY * 2, amplitude: amplitude * 2 });
    });

    it('fills the whole clip on a variation lane, too short to hold the name above it', () => {
        expect(waveformGeometry(100, 24, 1)).toEqual({ midY: 111, amplitude: 10 });
    });

    // Scales where insets in device px do not add back to whole numbers. A row of 29.99 has an area
    // just under the least one, so its waveform fills the body from 1 to 26.99.
    it.each([
        { trackHeight: 30, midY: 21.5, amplitude: 2.5 },
        { trackHeight: 29.99, midY: 13.995, amplitude: 12.995 },
        { trackHeight: 24, midY: 11, amplitude: 10 },
    ])('places the waveform of a $trackHeight px row alike at every display scale', (row) => {
        for (const scale of [0.8, 0.9, 1, 1.1, 1.2, 1.25, 1.3, 1.4, 1.5, 1.6, 1.75, 1.8, 2, 2.2, 2.4, 2.5, 3]) {
            const { midY, amplitude } = waveformGeometry(0, row.trackHeight * scale, scale);

            expect(midY, `centre at ${scale}`).toBeCloseTo(row.midY * scale);
            expect(amplitude, `reach at ${scale}`).toBeCloseTo(row.amplitude * scale);
        }
    });
});

describe('a clip in a 40 px row', () => {
    it('runs from 1 to 37 with its notes from 19 to 34 when closed, as the mockup draws it', () => {
        const notes = resolveMidiClipFrame(false, 0, 0, 0, 40);

        expect(clipBodySpan(0, 40, 1, false)).toEqual({ top: 1, height: 36 });
        expect([notes.contentTop, notes.contentTop + notes.contentHeight]).toEqual([19, 34]);
    });

    it('keeps its body to 38 and its note area from 2 to 38 while edited in place', () => {
        const notes = resolveMidiClipFrame(true, 0, 0, 0, 40);

        expect(clipBodySpan(0, 40, 1, true)).toEqual({ top: 1, height: 37 });
        expect([notes.contentTop, notes.contentTop + notes.contentHeight]).toEqual([2, 38]);
    });
});

/** One paint of a clip: the CSS ink it used, or the two ends of a gradient, and its alpha. */
type Paint = { kind: 'body' | 'waveform' | 'note' | 'name' | 'stroke'; inks: string[]; alpha: number };

/** A gradient as the draw made it: down the clip for a body, across it for a name's veil. */
type Gradient = { down: boolean; stops: string[]; addColorStop: (at: number, css: string) => void };

const isBodyGradient = (ink: unknown): boolean => typeof ink === 'object' && (ink as Gradient).down;

/** The CSS ink of a flat paint. Anything else fails the test. */
const cssInk = (ink: unknown): string => {
    if (typeof ink !== 'string') {
        throw new TypeError(`expected a CSS ink, got ${typeof ink}`);
    }
    return ink;
};

function paintsOf(clip: ClipRenderModel, model: TimelineRenderModel, trackMuted: boolean, rowHeight = 80): Paint[] {
    const paints: Paint[] = [];
    const saved: number[] = [];
    const paint = (kind: Paint['kind'], ink: unknown): void => {
        const inks = typeof ink === 'object' ? (ink as Gradient).stops : [cssInk(ink)];
        paints.push({ kind, inks, alpha: ctx.globalAlpha });
    };
    const ctx = {
        globalAlpha: 1,
        fillStyle: '' as unknown,
        strokeStyle: '',
        lineWidth: 1,
        lineDashOffset: 0,
        font: '',
        beginPath: vi.fn(),
        closePath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        arc: vi.fn(),
        rect: vi.fn(),
        roundRect: vi.fn(),
        clip: vi.fn(),
        translate: vi.fn(),
        setLineDash: vi.fn(),
        save: () => saved.push(ctx.globalAlpha),
        restore: () => {
            ctx.globalAlpha = saved.pop() ?? ctx.globalAlpha;
        },
        createLinearGradient: (fromX: number, _fromY: number, toX: number): Gradient => {
            const stops: string[] = [];
            return { down: fromX === toX, stops, addColorStop: (_at, css) => stops.push(css) };
        },
        fill: () => paint(isBodyGradient(ctx.fillStyle) ? 'body' : 'waveform', ctx.fillStyle),
        fillRect: (_x: number, _y: number, _w: number, height: number) => {
            if (isBodyGradient(ctx.fillStyle)) {
                paint('body', ctx.fillStyle);
            } else if (height > 1) {
                paint('note', ctx.fillStyle);
            }
        },
        stroke: () => paint('stroke', ctx.strokeStyle),
        fillText: () => paint('name', ctx.fillStyle),
        measureText: () => ({ width: 10 }),
    };
    const canvas = { ctx: ctx as unknown as CanvasRenderingContext2D, model };
    drawClip(canvas, clip, { trackY: 0, trackHeight: rowHeight, trackMuted, ground: 'lane' });
    return paints;
}

const rgbaOf = (css: string): Rgba => clampRgba(parseCssColor(css)!);

/** `ink` at `alpha`, over an opaque ground, as a canvas composites it. */
function over(ink: Rgba, alpha: number, ground: Rgba): Rgba {
    const share = ink[3] * alpha;
    const mix = (channel: 0 | 1 | 2) => ink[channel] * share + ground[channel] * (1 - share);
    return [mix(0), mix(1), mix(2), 1];
}

function contrast(first: Rgba, second: Rgba): number {
    const luminance = ([red, green, blue]: Rgba) => {
        const linear = (value: number) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
        return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
    };
    const [low, high] = [luminance(first), luminance(second)].sort((a, b) => a - b);
    return (high! + 0.05) / (low! + 0.05);
}

const clipOf = (color: string, changes: Partial<ClipRenderModel>): ClipRenderModel => ({
    id: 'clip',
    startBeat: 0,
    endBeat: 8,
    name: 'Clip',
    color,
    type: 'audio',
    muted: false,
    midiNotes: [],
    audioBufferId: 'buffer',
    fadeInBeats: 0,
    fadeOutBeats: 0,
    ...changes,
});

/** One long note, and a crowded run that is drawn as one shape at the merged strength. */
const notes = [
    { id: 'long', pitch: 60, velocity: 100, startBeat: 0, duration: 2 },
    ...Array.from({ length: 100 }, (_unused, index) => ({
        id: `run-${index}`,
        pitch: 64,
        velocity: 100,
        startBeat: 4 + index * 0.02,
        duration: 0.01,
    })),
];

const modelOf = (selected: boolean): TimelineRenderModel => ({
    dataDirty: false,
    tracks: [],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: selected ? ['clip'] : [],
    playheadPosition: 0,
    viewportStartBeat: 0,
    viewportEndBeat: 16,
    beatsPerPixel: 1 / 25,
    pixelsPerBeat: 25,
    trackHeight: 80,
    scrollY: 0,
    tempo: 120,
    timeSignatureNumerator: 4,
    timeSignatureDenominator: 4,
});

const LOOKS = {
    rest: {},
    selected: { selected: true },
    muted: { muted: true },
    'muted by its track': { trackMuted: true },
    mutedSelected: { muted: true, selected: true },
    ghost: { ghost: true },
    'ghost selected': { ghost: true, selected: true },
} satisfies Record<string, { muted?: boolean; trackMuted?: boolean; ghost?: boolean; selected?: boolean }>;

type Look = { muted?: boolean; trackMuted?: boolean; ghost?: boolean; selected?: boolean };

/** Both kinds of clip, plain and as a linked instance, which has its own outline. */
function drawnLook(color: string, look: Look, changes: Partial<ClipRenderModel> = {}, rowHeight?: number): Paint[] {
    const clip = clipOf(color, { muted: look.muted ?? false, isGhost: look.ghost, ...changes });
    return paintsOf(clip, modelOf(look.selected ?? false), look.trackMuted ?? false, rowHeight);
}

const COLOURS = [
    ...new Set([...TRACK_COLOR_PALETTE, ...SECTION_COLORS, ...TRACK_COLOR_PRESETS, ...CLIP_COLOR_PRESETS]),
];

describe.each(['dark', 'light'] as const)('a clip as drawn over its lane in the %s theme', (theme) => {
    beforeEach(() => applyShippedTheme(theme));
    afterEach(removeShippedTheme);

    /** A lane of a track and a variation lane under it. */
    const lanes = () => {
        const palette = readTimelinePalette();
        return [palette.lane.rgba, palette.folderRow.rgba];
    };

    /** The body over each lane, at both ends of its gradient. */
    const grounds = (paints: Paint[]): Rgba[] => {
        const body = paints.find((paint) => paint.kind === 'body')!;
        return lanes().flatMap((lane) => body.inks.map((ink) => over(rgbaOf(ink), body.alpha, lane)));
    };

    const worst = (paint: Paint, under: Rgba[], strength = 1): number =>
        Math.min(
            ...under.map((ground) => contrast(over(rgbaOf(paint.inks[0]!), paint.alpha * strength, ground), ground))
        );

    it.each(COLOURS)('keeps every part of a %s clip readable in every look', (color) => {
        for (const [name, look] of Object.entries(LOOKS)) {
            const audio = drawnLook(color, look, { isLinkedInstance: true });
            const midi = drawnLook(color, look, { type: 'midi', midiNotes: notes });

            const names = audio.filter((paint) => paint.kind === 'name');
            expect(names).toHaveLength(1);
            expect(worst(names[0]!, grounds(audio)), `name, ${name}`).toBeGreaterThanOrEqual(4.5);

            const waveforms = audio.filter((paint) => paint.kind === 'waveform');
            expect(waveforms.length).toBeGreaterThan(0);
            expect(worst(waveforms[0]!, grounds(audio)), `waveform, ${name}`).toBeGreaterThanOrEqual(3);

            const bars = midi.filter((paint) => paint.kind === 'note');
            const full = bars.reduce((strongest, bar) => (bar.alpha > strongest.alpha ? bar : strongest));
            expect(worst(full, grounds(midi)), `note, ${name}`).toBeGreaterThanOrEqual(3);

            // The ring borders the lane as well as the body; a dashed outline lies on the body.
            const palette = readTimelinePalette();
            const marks = [...audio, ...drawnLook(color, look)].filter((paint) => paint.kind === 'stroke');
            const rings = marks.filter((paint) => paint.inks[0] === palette.lit.css);
            const wanted: Look = look;
            expect(rings.length > 0, `a ring, ${name}`).toBe(wanted.selected ?? false);
            for (const mark of rings) {
                expect(worst(mark, [...grounds(audio), ...lanes()]), `ring, ${name}`).toBeGreaterThanOrEqual(3);
            }
            const outlines = marks.filter((paint) => [palette.ghost.css, palette.linked.css].includes(paint.inks[0]!));
            expect(outlines.length).toBeGreaterThan(0);
            for (const outline of outlines) {
                expect(worst(outline, grounds(audio)), `outline, ${name}`).toBeGreaterThanOrEqual(3);
            }
        }
    });

    it.each(COLOURS)('keeps the name of a %s clip readable over its waveform in a short row', (color) => {
        for (const [name, look] of Object.entries(LOOKS)) {
            for (const audioBufferId of ['buffer', 'loading']) {
                const paints = drawnLook(color, look, { audioBufferId }, 24);
                const text = paints.find((paint) => paint.kind === 'name')!;
                // The bars are the one stroke in the gradient; the waveform is the one fill.
                const under = paints.find((paint) => paint.kind !== 'body' && paint.inks.length === 2)!;

                for (const ground of grounds(paints)) {
                    const behind = over(rgbaOf(under.inks[0]!), under.alpha, ground);
                    const onIt = over(rgbaOf(text.inks[0]!), text.alpha, behind);
                    expect(contrast(onIt, behind), `${name}, ${audioBufferId}`).toBeGreaterThanOrEqual(4.5);
                }
            }
        }
    });

    it.each(COLOURS)('draws the waveform and notes of a muted %s clip once faded, by their ink', (color) => {
        for (const [look, variant] of [
            [LOOKS.muted, 'muted'],
            [LOOKS.mutedSelected, 'mutedSelected'],
        ] as const) {
            const audio = drawnLook(color, look);
            const midi = drawnLook(color, look, { type: 'midi', midiNotes: notes });
            const palette = readTimelinePalette();
            const ink = palette.clipInk(color, variant).content.css;

            // A selected clip's handles are filled too, in the ring ink.
            expect(audio.filter((paint) => paint.kind === 'waveform' && paint.inks[0] !== palette.lit.css)).toEqual([
                { kind: 'waveform', inks: [ink], alpha: 1 },
            ]);
            expect(midi.filter((paint) => paint.kind === 'note')).toContainEqual({
                kind: 'note',
                inks: [ink],
                alpha: 1,
            });
        }
    });

    it('veils a fade on a muted clip no more than before, under a line in its dimmed ink', () => {
        const palette = readTimelinePalette();

        const paints = drawnLook('#336699', LOOKS.muted, { fadeInBeats: 2 });

        const wedge = paints.filter((paint) => paint.inks[0] === palette.lane.css);
        expect(wedge).toHaveLength(1);
        expect(wedge[0]!.alpha).toBeCloseTo(0.36);
        const lines = paints.filter((paint) => paint.kind === 'stroke');
        expect(lines).toContainEqual({
            kind: 'stroke',
            inks: [palette.clipInk('#336699', 'muted').content.css],
            alpha: 1,
        });
    });

    it.each(COLOURS)('keeps the generating label of a %s clip at 4.5:1 across its pulse', (color) => {
        for (const [name, look] of Object.entries(LOOKS)) {
            const paints = drawnLook(color, look, { generating: true });
            const pulse = paints.find((paint) => paint.kind === 'waveform')!;
            const label = paints.find((paint) => paint.kind === 'name')!;

            for (let now = 0; now < 1000; now += 5) {
                for (const lane of lanes()) {
                    const body = over(rgbaOf(pulse.inks[0]!), generatingBodyAlpha(now), lane);
                    const onIt = over(rgbaOf(label.inks[0]!), label.alpha, body);
                    expect(contrast(onIt, body), `${name} at ${now}`).toBeGreaterThanOrEqual(4.5);
                }
            }
        }
    });

    // A merged run is drawn at 0.74 and is under 3:1 even on a playing clip in the light theme, so
    // the bound here is that ghosting a clip never leaves one harder to read. A muted clip's notes
    // are just over 3:1 by design, which leaves its merged run under that.
    it.each(COLOURS)('keeps a crowded run on a %s clip readable when muted or ghosted', (color) => {
        const merged = (look: Look): number => {
            const paints = drawnLook(color, look, { type: 'midi', midiNotes: notes });
            const bars = paints.filter((paint) => paint.kind === 'note');
            const weakest = bars.reduce((faintest, bar) => (bar.alpha < faintest.alpha ? bar : faintest));
            return worst(weakest, grounds(paints));
        };

        expect(merged(LOOKS.ghost)).toBeGreaterThanOrEqual(Math.min(3, merged(LOOKS.rest)));
        for (const look of [LOOKS.muted, LOOKS.mutedSelected]) {
            expect(merged(look)).toBeGreaterThanOrEqual(1.8);
        }
    });

    it.each(COLOURS)('draws a muted ghost %s clip as a muted one with the ghost outline', (color) => {
        const muted = drawnLook(color, { muted: true });
        const { ghost } = readTimelinePalette();
        const isGhostOutline = (paint: Paint) => paint.kind === 'stroke' && paint.inks[0] === ghost.css;

        for (const look of [
            { muted: true, ghost: true },
            { trackMuted: true, ghost: true },
        ]) {
            const paints = drawnLook(color, look);

            expect(paints.filter(isGhostOutline).length).toBeGreaterThan(0);
            expect(paints.filter((paint) => !isGhostOutline(paint))).toEqual(muted);
        }
    });

    it.each(COLOURS)('gives a muted %s clip, track or both, one look clear of a playing clip', (color) => {
        const muted = drawnLook(color, { muted: true });

        expect(drawnLook(color, { trackMuted: true })).toEqual(muted);
        expect(drawnLook(color, { muted: true, trackMuted: true })).toEqual(muted);
        const playing = grounds(drawnLook(color, {}));
        for (const [index, ground] of grounds(muted).entries()) {
            expect(separationOklab(ground, playing[index]!)).toBeGreaterThanOrEqual(3);
        }
    });
});
