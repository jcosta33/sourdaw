import { describe, expect, it } from 'vitest';

import { type FermenterEffectValues } from '../../../models/FermenterEffectChain';
import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { effectPicture, type PicturedEffect } from '../effectPicture';

const picture = (effect: PicturedEffect, overrides: Partial<FermenterEffectValues>) =>
    effectPicture(effect, { ...DEFAULT_PATCH, ...overrides });

const shapes = (effect: PicturedEffect, overrides: Partial<FermenterEffectValues>) => picture(effect, overrides).shapes;

describe('the effect pictures', () => {
    it('draws the untouched signal for voice while the engine skips its drive, its only knob', () => {
        const [reference, curve] = shapes('voice', { voiceDrive: 0.001 }).lines;
        const [from, to] = reference!.points;

        for (const point of curve!.points) {
            const onReference = from!.y + ((point.x - from!.x) / (to!.x - from!.x)) * (to!.y - from!.y);
            expect(point.y).toBeCloseTo(onReference, 10);
        }
    });

    // The engine skips a mix of 0.001 and runs one of 0.0011.
    it.each([
        ['distortion', 'distMix', 1, { distDrive: 8 }, 'Distortion curve, off'],
        ['compressor', 'compMix', 1, { compThreshold: -20, compRatio: 4 }, 'Compressor curve, off'],
        ['delay', 'delayMix', 1, { delayTime: 500, delayFeedback: 0.5 }, 'Delay repeats, off'],
        ['chorus', 'chorusMix', 1, { chorusRate: 2, chorusDepth: 0.8 }, 'Chorus sweep, off'],
        ['phaser', 'phaserMix', 0.5, { phaserDepth: 0.8 }, 'Phaser response at mid-sweep, off'],
    ] as const)(
        'draws %s quietly while the engine skips it, as at a %s of %s, and calls it off',
        (effect, mixKey, drawnMix, knobs, offName) => {
            const off = picture(effect, { ...knobs, [mixKey]: 0.001 });
            const on = shapes(effect, { ...knobs, [mixKey]: drawnMix });

            expect(off.shapes).toEqual({ ...on, quiet: true });
            expect(off.name).toBe(offName);
            expect(off.words).toEqual([{ text: 'Off', accent: false }]);

            expect(on.quiet).toBe(false);
            expect(shapes(effect, { ...knobs, [mixKey]: 0.0011 }).quiet).toBe(false);
        }
    );

    it('marks the chorus’s right sweep as the second side', () => {
        const [right, left] = shapes('chorus', { chorusMix: 0, chorusDepth: 0.8 }).lines;

        // The right side starts a quarter cycle on, at its longest delay, and the left in the middle of its sweep.
        expect(right!.points[0]!.y).toBeCloseTo(14 / 16, 10);
        expect(right!.secondSide).toBe(true);
        expect(left!.points[0]!.y).toBeCloseTo(10 / 16, 10);
        expect(left!.secondSide).toBeUndefined();
    });

    it('shows the phaser’s notches while it is off', () => {
        const [line] = shapes('phaser', { phaserDepth: 0.8, phaserMix: 0 }).lines;

        // The picture's foot is -36 dB and its top 6 dB: a notch reaches below -20 dB.
        expect(Math.min(...line!.points.map((point) => point.y))).toBeLessThan((-20 + 36) / 42);
    });

    it('turns the voice curve quiet at the drive the engine skips', () => {
        expect(shapes('voice', { voiceDrive: 0.001 }).quiet).toBe(true);
        expect(shapes('voice', { voiceDrive: 0.0011 }).quiet).toBe(false);
    });

    it('mixes an effect that is on as its mix says', () => {
        const { dot } = shapes('compressor', { compThreshold: -20, compRatio: 4, compMix: 0.5 });

        // Half the signal dry and half 7.5 dB up: -20 dB in comes out at -15.46 dB.
        expect(dot!.y).toBeCloseTo((60 + -20 + 20 * Math.log10(0.5 + 0.5 * 10 ** (7.5 / 20))) / 60, 10);
    });

    it('keeps the compressor’s handle on the line it draws while off', () => {
        const { dot, lines } = shapes('compressor', { compThreshold: -20, compRatio: 4, compMix: 0 });

        // -20 dB in would come out at -12.5 dB.
        expect(dot!.x).toBeCloseTo(40 / 60, 10);
        expect(dot!.y).toBeCloseTo(47.5 / 60, 10);
        expect(lines[1]!.points).toContainEqual(dot);
    });

    it('marks the compressor’s threshold with its makeup on top, at a hard corner', () => {
        const { dot, lines } = shapes('compressor', { compThreshold: -20, compRatio: 4, compMix: 1 });

        // -20 dB in comes out at -12.5 dB.
        expect(dot!.x).toBeCloseTo(40 / 60, 10);
        expect(dot!.y).toBeCloseTo(47.5 / 60, 10);
        expect(lines[1]!.points).toContainEqual(dot);
    });

    // The engine's makeup is half the reduction a 0 dB signal gets: (1 - 1 / ratio) × -threshold / 2.
    it.each([
        // 28.5 dB of makeup: -60 dB in comes out at -31.5 dB, and 0 dB in at -28.5 dB.
        { compThreshold: -60, compRatio: 20, corner: [0, 28.5 / 60], full: [1, 31.5 / 60] },
        // At 1:1 the makeup is 0 dB and nothing bends.
        { compThreshold: -20, compRatio: 1, corner: [40 / 60, 40 / 60], full: [1, 1] },
    ])(
        'draws the compressor’s makeup at $compThreshold dB and $compRatio:1',
        ({ compThreshold, compRatio, corner, full }) => {
            const { dot, lines } = shapes('compressor', { compThreshold, compRatio, compMix: 1 });
            const end = lines[1]!.points.at(-1)!;

            expect(dot!.x).toBeCloseTo(corner[0]!, 10);
            expect(dot!.y).toBeCloseTo(corner[1]!, 10);
            expect(end.x).toBeCloseTo(full[0]!, 10);
            expect(end.y).toBeCloseTo(full[1]!, 10);
        }
    );

    it('stands the delay’s repeats from the plot’s foot at the set time while it is off', () => {
        const { pulses } = shapes('delay', { delayTime: 500, delayFeedback: 0.5, delayMix: 0 });

        // The drag takes the time by the first repeat's column, and it stands there, under a dry pulse of nothing.
        expect(pulses.map((pulse) => pulse.x)).toEqual([0, 0.25, 0.5, 0.75, 1]);
        expect(pulses.map((pulse) => pulse.y)).toEqual([0, 1, 0.5, 0.25, 0.125]);
    });

    it('stands each delay repeat one time further on, lower by the feedback', () => {
        const { pulses } = shapes('delay', { delayTime: 500, delayFeedback: 0.5, delayMix: 0.4 });

        expect(pulses.map((pulse) => pulse.x)).toEqual([0, 0.25, 0.5, 0.75, 1]);
        expect(pulses.map((pulse) => pulse.y)).toEqual([0.6, 0.4, 0.2, 0.1, 0.05]);
    });

    it('names a threshold a macro left between steps as its knob prints it', () => {
        const { name, words } = picture('compressor', { compThreshold: -20.123456, compMix: 0.5 });

        expect(name).toContain('threshold -20.1 dB,');
        expect(words[0]!.text).toContain('threshold -20.1 dB,');
    });

    it('stands each EQ handle at its band’s frequency and gain, named', () => {
        const { handles } = shapes('eq', { eqLowFreq: 20, eqLowGain: -24, eqMidGain: 12, eqHighFreq: 20_000 });

        expect(handles).toEqual([
            { name: 'Low', x: 0, y: 0 },
            { name: 'Mid', x: expect.closeTo(Math.log(50) / Math.log(1000), 10), y: 0.75 },
            { name: 'High', x: 1, y: 0.5 },
        ]);
    });

    it('draws the EQ’s sum line to a narrow bell’s full gain, over the whole axis', () => {
        const [line] = shapes('eq', { eqMidFreq: 1234, eqMidGain: 24, eqMidQ: 10 }).lines;

        expect(line!.points[0]!.x).toBe(0);
        expect(line!.points.at(-1)!.x).toBeCloseTo(1, 10);
        expect(Math.max(...line!.points.map((point) => point.y))).toBeCloseTo(1, 6);
    });

    it('marks ±12 dB and 0 across the EQ’s ±24 dB', () => {
        expect(shapes('eq', {}).grid.up).toEqual([0.75, 0.5, 0.25]);
    });

    it('names each EQ band’s values, and says when the engine skips them all', () => {
        const off = picture('eq', { eqLowGain: 0.1 });
        const on = picture('eq', { eqMidFreq: 2500, eqMidGain: -3, eqMidQ: 1.4 });

        expect(off.name).toMatch(/^EQ curve, off, low 100 Hz /u);
        expect(off.words).toEqual([{ text: 'Off', accent: false }]);
        expect(on.name).toContain('mid 2.5 kHz −3.0 dB Q 1.4,');
        expect(on.words).toEqual([]);
    });

    it('draws the EQ quietly only while the engine skips every band', () => {
        expect(shapes('eq', { eqLowGain: 0.1 }).quiet).toBe(true);
        expect(shapes('eq', { eqMidGain: -3 }).quiet).toBe(false);
    });

    it('names the chorus’s two sides, the left in the device colour', () => {
        const { name, words } = picture('chorus', { chorusMix: 0.5 });

        expect(name).toContain('left and right');
        expect(words).toEqual([
            { text: 'Left', accent: true },
            { text: 'Right', accent: false },
        ]);
    });
});
