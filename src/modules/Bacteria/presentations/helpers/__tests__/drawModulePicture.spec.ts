import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    BACTERIA_BUILTIN_BODIES,
    DEFAULT_BAND,
    type BacteriaBand,
    type BacteriaDistortionMode,
    type BacteriaFilterMode,
} from '../../../models/BacteriaPatch';
import { DRIVE_CURVE_STEPS, DRIVE_CURVE_TABLE_SIZE } from '../bacteriaEngineConstants';
import { drawModulePicture, type BacteriaModuleId } from '../drawModulePicture';
import { type PictureRole, type PictureSize } from '../picturePath';

const DISTORTION_MODES: BacteriaDistortionMode[] = [
    'soft-clip',
    'hard-clip',
    'foldback',
    'wavefold',
    'bitcrush',
    'tube',
    'breakdown',
    'smudge',
    'custom',
];
const FILTER_MODES: BacteriaFilterMode[] = ['lowpass', 'highpass', 'bandpass', 'notch', 'formant', 'comb'];

const MODULE_IDS: BacteriaModuleId[] = [
    'distortion',
    'filter',
    'chorus',
    'phaser',
    'granular',
    'spectral',
    'freqShift',
    'lofi',
    'convolution',
];

const WIDTH = 162;
const HEIGHT = 158;
const MIDDLE = HEIGHT / 2;

type Drawing = { moduleId: BacteriaModuleId; settings?: Partial<BacteriaBand>; size?: PictureSize };

const draw = ({ moduleId, settings, size = 'large' }: Drawing) => {
    const width = size === 'large' ? WIDTH : 40;
    const height = size === 'large' ? HEIGHT : 24;
    return drawModulePicture(moduleId, { band: { ...DEFAULT_BAND, ...settings }, width, height, size });
};

const pathsOf = (drawing: Drawing, role: PictureRole = 'line'): string[] =>
    draw(drawing)
        .filter((shape) => shape.role === role)
        .map((shape) => shape.d);

/** Every point a path visits. */
const vertices = (d: string): { x: number; y: number }[] => {
    const points: { x: number; y: number }[] = [];
    const tokens = d.match(/[MLHVZ]|[^MLHVZ ]+/g) ?? [];
    let command = '';
    let x = 0;
    let y = 0;
    let index = 0;
    while (index < tokens.length) {
        const token = tokens[index] ?? '';
        if (/^[MLHVZ]$/.test(token)) {
            command = token;
            index += 1;
            continue;
        }
        if (command === 'H') {
            x = Number(token);
        } else if (command === 'V') {
            y = Number(token);
        } else {
            x = Number(token);
            index += 1;
            y = Number(tokens[index]);
        }
        points.push({ x, y });
        index += 1;
    }
    return points;
};

const lineOf = (drawing: Drawing) => vertices(pathsOf(drawing).join(''));

const distinct = (values: number[]): number => new Set(values).size;

const filterDbAt = (settings: Partial<BacteriaBand>, hz: number): number => {
    const x = (Math.log(hz / 20) / Math.log(1000)) * WIDTH;
    const points = lineOf({ moduleId: 'filter', settings });
    const nearest = points.reduce((best, point) => (Math.abs(point.x - x) < Math.abs(best.x - x) ? point : best));
    return 18 - (nearest.y * 54) / HEIGHT;
};

describe('drawModulePicture', () => {
    it('draws a hard clip flat at both ends', () => {
        const curve = lineOf({ moduleId: 'distortion', settings: { distortionMode: 'hard-clip', drive: 25 } });

        const left = curve.filter((point) => point.x < WIDTH * 0.4).map((point) => point.y);
        const right = curve.filter((point) => point.x > WIDTH * 0.6).map((point) => point.y);

        expect(distinct(left)).toBe(1);
        expect(distinct(right)).toBe(1);
        expect(left[0]).toBeGreaterThan(right[0] ?? HEIGHT);
    });

    it.each(['breakdown', 'custom', 'smudge'] as const)('draws %s as the soft clip the engine plays', (mode) => {
        // Custom here has no drawn curve, so the handles it holds are not played.
        const settings: Partial<BacteriaBand> = { distortionMode: mode, driveCurveY1: 0.8 };

        const drawn = pathsOf({ moduleId: 'distortion', settings });

        expect(drawn).toEqual(pathsOf({ moduleId: 'distortion', settings: { distortionMode: 'soft-clip' } }));
    });

    // Each level is what the shipped engine gave that steady input at Drive 25, times the Drive gain of 6.
    // The inputs from 0.75 up are louder than the curve's width.
    const inputs = [-1, -0.3, -0.05, 0, 0.05, 0.2, 0.4, 0.75, 1];
    const lifted = { driveCurveX1: -0.5, driveCurveY1: 0.8, driveCurveX2: 0.25, driveCurveY2: 0.9 };
    const steep = { driveCurveX1: 1, driveCurveY1: -1, driveCurveX2: -1, driveCurveY2: 1 };

    it.each([
        {
            name: 'a curve that is not zero at silence',
            curve: lifted,
            asymmetry: 0,
            levels: [-1.7035, -0.91456, -0.08651, 0, 0.06979, 0.20538, 0.29116, 0.2965, 0.2965],
        },
        {
            name: 'that curve with asymmetry',
            curve: lifted,
            asymmetry: 0.6,
            levels: [-1.19245, -0.64019, -0.06055, 0, 0.09073, 0.267, 0.37851, 0.38546, 0.38546],
        },
        {
            name: 'a curve that is upright in the middle',
            curve: steep,
            asymmetry: 0,
            levels: [-1, -0.98442, -0.67986, 0, 0.67986, 0.93446, 0.99973, 1, 1],
        },
    ])('draws $name with the levels the engine plays', ({ curve, asymmetry, levels }) => {
        const settings: Partial<BacteriaBand> = {
            ...curve,
            distortionMode: 'custom',
            driveCurveDrawn: true,
            drive: 25,
            asymmetry,
        };
        const points = lineOf({ moduleId: 'distortion', settings });
        /** The line's height at one input, read between the two points around it. */
        const heightAt = (input: number): number => {
            const x = ((input + 1) / 2) * WIDTH;
            const after = points.findIndex((point) => point.x >= x - 0.05);
            const right = points[after] ?? { x: 0, y: 0 };
            const left = points[after - 1] ?? right;
            let share = 0;
            if (right.x > left.x) {
                share = (x - left.x) / (right.x - left.x);
            }
            return left.y + share * (right.y - left.y);
        };
        // The picture puts its loudest level, here at one of the two ends, near the edge.
        const top = Math.max(...levels.map((level) => Math.abs(level)));

        for (const [index, input] of inputs.entries()) {
            const expected = MIDDLE - ((levels[index] ?? 0) / top) * MIDDLE * 0.96;
            expect(heightAt(input)).toBeCloseTo(expected, 0);
        }
    });

    it('fills the drive curve table the way the engine does', () => {
        const engine = readFileSync(resolve(process.cwd(), 'crates/daw-dsp/src/bacteria/waveshaper.rs'), 'utf8');

        expect(Number(engine.match(/const LUT_SIZE: usize = (\d+);/)?.[1])).toBe(DRIVE_CURVE_TABLE_SIZE);
        expect(Number(engine.match(/const CURVE_STEPS: usize = (\d+);/)?.[1])).toBe(DRIVE_CURVE_STEPS);
    });

    it('draws as many Bitcrush levels as the bits allow', () => {
        const settings: Partial<BacteriaBand> = { distortionMode: 'bitcrush', bitDepth: 2, drive: 0 };

        const curve = lineOf({ moduleId: 'distortion', settings });

        // Two bits give four steps either side of zero.
        expect(distinct(curve.map((point) => point.y))).toBe(9);
    });

    it('draws a 1 kHz lowpass at least 12 dB lower at 10 kHz than at 100 Hz', () => {
        const settings: Partial<BacteriaBand> = { filterMode: 'lowpass', filterCutoff: 1000 };

        expect(filterDbAt(settings, 100) - filterDbAt(settings, 10_000)).toBeGreaterThanOrEqual(12);
    });

    it('draws a bandpass peaking at its cutoff', () => {
        const settings: Partial<BacteriaBand> = {
            filterMode: 'bandpass',
            filterCutoff: 1000,
            filterResonance: 0.9,
        };

        const curve = lineOf({ moduleId: 'filter', settings });

        const peak = curve.reduce((best, point) => (point.y < best.y ? point : best));

        expect(20 * 1000 ** (peak.x / WIDTH)).toBeGreaterThan(900);
        expect(20 * 1000 ** (peak.x / WIDTH)).toBeLessThan(1100);
    });

    it('takes a full-resonance Notch to the floor at a cutoff between its grid points', () => {
        const settings: Partial<BacteriaBand> = { filterMode: 'notch', filterCutoff: 987, filterResonance: 1 };

        const curve = lineOf({ moduleId: 'filter', settings });

        expect(Math.max(...curve.map((point) => point.y))).toBe(HEIGHT);
        expect(curve.every((point) => Number.isFinite(point.y))).toBe(true);
    });

    it('peaks Bandpass at its cutoff with the height the engine gives it', () => {
        const x = (Math.log(987 / 20) / Math.log(1000)) * WIDTH;
        const peakOf = (filterResonance: number) => {
            const settings: Partial<BacteriaBand> = { filterMode: 'bandpass', filterCutoff: 987, filterResonance };
            const curve = lineOf({ moduleId: 'filter', settings });
            return curve.reduce((best, point) => (Math.abs(point.x - x) < Math.abs(best.x - x) ? point : best));
        };

        // At its cutoff the engine's band output has a gain of 1 over 2 − 1.98 × resonance.
        const unclipped = 20 * Math.log10(1 / (2 - 1.98 * 0.9));

        expect(peakOf(0.9).y).toBeCloseTo((HEIGHT * (18 - unclipped)) / 54, 0);
        // At full resonance that is 34 dB, past the picture's top.
        expect(peakOf(1).y).toBe(0);
    });

    it('draws a highpass at least 12 dB lower two octaves below its cutoff', () => {
        const settings: Partial<BacteriaBand> = { filterMode: 'highpass', filterCutoff: 1000 };

        expect(filterDbAt(settings, 1000) - filterDbAt(settings, 250)).toBeGreaterThanOrEqual(12);
    });

    it('turns Foldback back past its threshold', () => {
        const settings: Partial<BacteriaBand> = { distortionMode: 'foldback', foldbackThreshold: 0.5, drive: 0 };

        const curve = lineOf({ moduleId: 'distortion', settings });
        const highest = curve.reduce((best, point) => (point.y < best.y ? point : best));

        // The input passes the threshold three quarters of the way across, and folds to 0 by the end.
        expect(highest.x).toBeCloseTo(WIDTH * 0.75, -0.5);
        expect(curve.at(-1)?.y).toBeCloseTo(MIDDLE, 0);
    });

    it('leans Tube to one side with a Bias', () => {
        const settings: Partial<BacteriaBand> = { distortionMode: 'tube', tubeBias: 1, drive: 0 };

        const curve = lineOf({ moduleId: 'distortion', settings });
        const below = (curve[0]?.y ?? MIDDLE) - MIDDLE;
        const above = MIDDLE - (curve.at(-1)?.y ?? MIDDLE);

        expect(above - below).toBeGreaterThan(5);
    });

    it('draws every single tooth of the Comb from its true peak to its true trough', () => {
        const settings: Partial<BacteriaBand> = { filterMode: 'comb', filterCutoff: 100, filterResonance: 0.9 };

        const curve = lineOf({ moduleId: 'filter', settings });
        const yAt = (hz: number) => {
            const x = (Math.log(hz / 20) / Math.log(1000)) * WIDTH;
            const nearest = curve.reduce((best, next) => (Math.abs(next.x - x) < Math.abs(best.x - x) ? next : best));
            return nearest.y;
        };
        // Its teeth are 100 Hz apart. A peak stands at 20 dB, past the picture's top.
        const trough = (HEIGHT * (18 - 20 * Math.log10(1 / 1.9))) / 54;

        for (const tooth of [1, 2, 3, 4, 5, 6, 7]) {
            expect(yAt(tooth * 100)).toBe(0);
            expect(yAt(tooth * 100 - 50)).toBeCloseTo(trough, 0);
        }
    });

    it('draws Comb teeth closer than the grid between their two true heights', () => {
        const settings: Partial<BacteriaBand> = { filterMode: 'comb', filterCutoff: 100, filterResonance: 0.9 };
        const from = (Math.log(800 / 20) / Math.log(1000)) * WIDTH;

        const heights = lineOf({ moduleId: 'filter', settings })
            .filter((point) => point.x > from)
            .map((point) => point.y);
        const trough = (HEIGHT * (18 - 20 * Math.log10(1 / 1.9))) / 54;

        expect(distinct(heights)).toBe(2);
        expect(Math.min(...heights)).toBe(0);
        expect(Math.max(...heights)).toBeCloseTo(trough, 0);
    });

    it('swings Chorus by its depth, two cycles for each hertz of its rate', () => {
        const curve = lineOf({ moduleId: 'chorus', settings: { chorusRate: 1.5, chorusDepth: 0.5 } });

        const rises = curve.filter((point, index) => point.y < MIDDLE && (curve[index - 1]?.y ?? 0) >= MIDDLE);

        expect(rises).toHaveLength(3);
        expect(Math.min(...curve.map((point) => point.y))).toBeCloseTo(MIDDLE - 0.5 * MIDDLE * 0.94, 0);
    });

    it('draws a second, different line for the other Chorus channel', () => {
        const [first] = pathsOf({ moduleId: 'chorus' });
        const [second] = pathsOf({ moduleId: 'chorus' }, 'second-line');

        expect(second).toBeDefined();
        expect(second).not.toBe(first);
    });

    it('holds the three Phaser notches still at no depth', () => {
        const lines = pathsOf({ moduleId: 'phaser', settings: { phaserDepth: 0 } });

        const heights = lines.map((d) => distinct(vertices(d).map((point) => point.y)));

        expect(heights).toEqual([1, 1, 1]);
    });

    it('starts one grain for each turn of the density', () => {
        const [line = ''] = pathsOf({ moduleId: 'granular', settings: { grainDensity: 10, grainSize: 50 } });

        // Ten a second over 400 ms.
        expect(line.split('M')).toHaveLength(4 + 1);
    });

    it.each([
        { grainPosOffset: 0, grainPitch: 7 },
        { grainPosOffset: 0, grainFreeze: true },
    ])('draws silent grains as a flat line along the floor for %j', (settings) => {
        const shapes = draw({ moduleId: 'granular', settings });

        expect(shapes.map((shape) => shape.role)).toEqual(['line']);
        expect(lineOf({ moduleId: 'granular', settings })).toEqual([
            { x: 0, y: HEIGHT - 1 },
            { x: WIDTH, y: HEIGHT - 1 },
        ]);
    });

    it('draws grains that have room to sound', () => {
        const curve = lineOf({ moduleId: 'granular', settings: { grainPosOffset: 100, grainPitch: 7 } });

        expect(distinct(curve.map((point) => point.y))).toBeGreaterThan(1);
    });

    it('keeps the fastest movement cheap on a tile', () => {
        const grains = lineOf({ moduleId: 'granular', settings: { grainDensity: 100 }, size: 'tile' });
        const chorus = lineOf({ moduleId: 'chorus', settings: { chorusRate: 20 }, size: 'tile' });

        expect(grains.length).toBeLessThan(200);
        expect(chorus.length).toBeLessThan(100);
    });

    it('keeps the spectral bars at one height while frozen', () => {
        const tops = (spectralFreeze: boolean) =>
            lineOf({ moduleId: 'spectral', settings: { spectralFreeze } }).filter((point) => point.y < HEIGHT);

        expect(distinct(tops(true).map((point) => point.y))).toBe(1);
        expect(distinct(tops(false).map((point) => point.y))).toBeGreaterThan(1);
    });

    it.each([
        { size: 'large' as const, bars: 24, floor: HEIGHT },
        { size: 'tile' as const, bars: 10, floor: 24 },
    ])('keeps a pixel of every silent spectral bar at Blur 0 on the $size picture', ({ size, bars, floor }) => {
        const points = lineOf({ moduleId: 'spectral', settings: { spectralBlur: 0 }, size });

        const tops = points.filter((point) => point.y < floor);

        expect(tops).toHaveLength(bars);
        expect(Math.max(...tops.map((point) => point.y))).toBe(floor - 1);
    });

    it('moves the shifted partials by the shift, down for a negative one', () => {
        const settings: Partial<BacteriaBand> = { freqShiftHz: -500 };

        const [ghost = ''] = pathsOf({ moduleId: 'freqShift', settings }, 'ghost');
        const [first] = lineOf({ moduleId: 'freqShift', settings });

        expect((first?.x ?? 0) - (vertices(ghost)[0]?.x ?? 0)).toBeCloseTo(-0.5 * (WIDTH / 6) * 0.9, 0);
    });

    it('draws Lo-Fi with Amount and Codec at 0 as the plain tone', () => {
        const settings: Partial<BacteriaBand> = {
            lofiAmount: 0,
            codecArtifact: 0,
            bitDepth: 2,
            sampleRateReduce: 16,
        };

        const curve = lineOf({ moduleId: 'lofi', settings });
        // One point for each of the 96 samples, and the one that closes the turn.
        const error = curve.map((point, sample) => {
            const tone = MIDDLE - Math.sin((2 * Math.PI * sample) / 96) * MIDDLE * 0.94;
            return Math.abs(point.y - tone);
        });

        expect(curve).toHaveLength(97);
        expect(Math.max(...error)).toBeLessThan(0.1);
    });

    it('draws an untouched Lo-Fi tone without steps, from the middle back to the middle', () => {
        const [line = ''] = pathsOf({ moduleId: 'lofi' });
        const curve = vertices(line);

        expect(line).not.toMatch(/[HV]/);
        expect(curve[0]).toEqual({ x: 0, y: MIDDLE });
        expect(curve.at(-1)).toEqual({ x: WIDTH, y: MIDDLE });
    });

    it('holds flat steps while Lo-Fi divides the rate', () => {
        const settings: Partial<BacteriaBand> = { lofiAmount: 40, sampleRateReduce: 8 };

        const curve = lineOf({ moduleId: 'lofi', settings });

        // Twelve holds of eight samples, each a move to its height and a run along it.
        expect(curve).toHaveLength(12 * 2);
        expect(curve[1]?.y).toBe(curve[0]?.y);
        expect(curve[1]?.x).toBeCloseTo(WIDTH / 12, 0);
    });

    it('rounds the Lo-Fi tone to as many levels as the bits allow', () => {
        const settings: Partial<BacteriaBand> = { lofiAmount: 100, bitDepth: 2 };

        const curve = lineOf({ moduleId: 'lofi', settings });

        expect(distinct(curve.map((point) => point.y))).toBe(9);
    });

    it('shows both halves of the tone when Lo-Fi holds half a turn at a time', () => {
        const settings: Partial<BacteriaBand> = { lofiAmount: 40, sampleRateReduce: 48 };

        const heights = lineOf({ moduleId: 'lofi', settings }).map((point) => point.y);

        expect(distinct(heights)).toBe(2);
        expect(Math.min(...heights)).toBeLessThan(MIDDLE);
        expect(Math.max(...heights)).toBeGreaterThan(MIDDLE);
    });

    it('reads a hold the turn cuts short at the middle of what is left of it', () => {
        const settings: Partial<BacteriaBand> = { lofiAmount: 40, sampleRateReduce: 64 };

        const heights = lineOf({ moduleId: 'lofi', settings }).map((point) => point.y);

        expect(Math.min(...heights)).toBeLessThan(MIDDLE);
        expect(Math.max(...heights)).toBeGreaterThan(MIDDLE);
    });

    it('draws no body as a flat line', () => {
        const curve = lineOf({ moduleId: 'convolution', settings: { convolutionIr: '' } });

        expect(curve.map((point) => point.y)).toEqual([MIDDLE, MIDDLE]);
    });

    it.each(BACTERIA_BUILTIN_BODIES)('draws the %s body moving', (convolutionIr) => {
        const curve = lineOf({ moduleId: 'convolution', settings: { convolutionIr } });

        // The loudest column reaches nearly to an edge, whichever way it swings.
        expect(Math.max(...curve.map((point) => Math.abs(point.y - MIDDLE)))).toBeGreaterThan(MIDDLE * 0.9);
    });

    it('ends a short body where the engine cuts it off, while the spring rings on', () => {
        // The engine's short responses are 1024 samples at 44.1 kHz, of the 40 ms drawn.
        const end = (1024 / 44_100 / 0.04) * WIDTH;
        const swing = (convolutionIr: 'ceramic' | 'metal' | 'spring', from: number, to: number) => {
            const curve = lineOf({ moduleId: 'convolution', settings: { convolutionIr } });
            const within = curve.filter((point) => point.x > from && point.x < to);
            return Math.max(...within.map((point) => Math.abs(point.y - MIDDLE)));
        };

        // Still moving just before the end, and flat from there on.
        expect(swing('ceramic', end - 10, end - 1)).toBeGreaterThan(2);
        expect(swing('ceramic', end + 1, WIDTH)).toBeLessThanOrEqual(0.5);
        expect(swing('metal', end + 1, WIDTH)).toBeLessThanOrEqual(0.5);
        expect(swing('spring', end + 1, WIDTH)).toBeGreaterThan(2);
    });
});

const LOWEST: Partial<BacteriaBand> = {
    drive: 0,
    asymmetry: -1,
    foldbackThreshold: 0.1,
    bitDepth: 1,
    sampleRateReduce: 1,
    tubeBias: 0,
    filterCutoff: 20,
    filterResonance: 0,
    chorusRate: 0.01,
    chorusDepth: 0,
    phaserRate: 0.01,
    phaserDepth: 0,
    grainSize: 10,
    grainDensity: 1,
    grainPosOffset: 0,
    grainPitch: -24,
    spectralBlur: 0,
    freqShiftHz: -1000,
    lofiAmount: 0,
    codecArtifact: 0,
};

const HIGHEST: Partial<BacteriaBand> = {
    drive: 100,
    asymmetry: 1,
    foldbackThreshold: 1,
    bitDepth: 24,
    sampleRateReduce: 64,
    tubeBias: 1,
    filterCutoff: 20_000,
    filterResonance: 1,
    chorusRate: 20,
    chorusDepth: 1,
    phaserRate: 10,
    phaserDepth: 1,
    grainSize: 500,
    grainDensity: 100,
    grainPosOffset: 2000,
    grainPitch: 24,
    spectralBlur: 1,
    freqShiftHz: 1000,
    lofiAmount: 100,
    codecArtifact: 1,
};

const EXTREMES: Partial<BacteriaBand>[] = [
    LOWEST,
    HIGHEST,
    // Combinations that all-low and all-high miss.
    { ...HIGHEST, grainPosOffset: 0, grainWindow: 'gaussian', grainFreeze: true },
    { ...LOWEST, drive: 100, filterResonance: 1, lofiAmount: 100 },
    ...DISTORTION_MODES.map((distortionMode) => ({ ...HIGHEST, distortionMode })),
    ...DISTORTION_MODES.map((distortionMode) => ({ ...LOWEST, distortionMode })),
    { ...HIGHEST, distortionMode: 'custom', driveCurveDrawn: true },
    { ...LOWEST, distortionMode: 'custom', driveCurveDrawn: true },
    ...FILTER_MODES.map((filterMode) => ({ ...HIGHEST, filterMode })),
    ...FILTER_MODES.map((filterMode) => ({ ...LOWEST, filterMode })),
    ...BACTERIA_BUILTIN_BODIES.map((convolutionIr) => ({ ...HIGHEST, convolutionIr })),
];

const BOXES = [
    { width: 40, height: 10, size: 'tile' },
    { width: 40, height: 24, size: 'tile' },
    { width: 162, height: 142, size: 'large' },
    { width: 162, height: 158, size: 'large' },
] as const;

describe('drawModulePicture at the ends of every range', () => {
    it.each(MODULE_IDS)('keeps every %s point finite and inside the box', (moduleId) => {
        const strays = BOXES.flatMap((box) =>
            EXTREMES.flatMap((settings) => {
                const shapes = drawModulePicture(moduleId, { ...box, band: { ...DEFAULT_BAND, ...settings } });
                return shapes.flatMap((shape) =>
                    vertices(shape.d).filter(({ x, y }) => !(x >= 0 && x <= box.width && y >= 0 && y <= box.height))
                );
            })
        );

        expect(strays).toEqual([]);
    });
});
