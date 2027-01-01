import { describe, it, expect } from 'vitest';

import { nextUp } from '#/helpers/__tests__/floatSteps';

import {
    SEND_MIN_DB,
    FADER_HEADROOM_DB,
    FADER_MAX_GAIN,
    clampFaderGain,
    CLIP_GAIN_LAW,
    CLIP_MAX_GAIN,
    dbToGain,
    DEFAULT_PAN_LAW_DB,
    describeLinearCeilingRefusal,
    faderPositionToValue,
    faderValueToPosition,
    formatGainDb,
    fromStereoPan,
    gainLaneLevelLaw,
    gainToDb,
    isPanLawDb,
    type LevelArgument,
    type LevelLaw,
    levelToSendPosition,
    METER_FLOOR_DB,
    PAN_LAW_GLIDE_TIME_CONSTANT_SECONDS,
    PAN_LAW_OPTIONS,
    PAN_SCALE_MAX,
    panLawCompensationGain,
    panLawStereoGains,
    resolveLevelArgument,
    resolveLevelFields,
    SEND_LEVEL_LAW,
    TRACK_FADER_LAW,
    sendPositionToLevel,
    toStereoPan,
} from '../audioLevelLaw';

describe('dbToGain', () => {
    it('maps 0 dB to unity gain', () => {
        expect(dbToGain(0)).toBe(1);
    });

    it('maps -6.0206 dB to half amplitude', () => {
        expect(dbToGain(-6.0206)).toBeCloseTo(0.5, 5);
    });

    it('maps -20 dB to a tenth of amplitude', () => {
        expect(dbToGain(-20)).toBeCloseTo(0.1, 10);
    });

    it('maps +6.0206 dB to double amplitude', () => {
        expect(dbToGain(6.0206)).toBeCloseTo(2, 4);
    });
});

describe('gainToDb', () => {
    it('maps unity gain to 0 dB', () => {
        expect(gainToDb(1)).toBe(0);
    });

    it('maps half amplitude to about -6.02 dB', () => {
        expect(gainToDb(0.5)).toBeCloseTo(-6.0206, 4);
    });

    it('reports negative infinity for silence rather than NaN', () => {
        expect(gainToDb(0)).toBe(Number.NEGATIVE_INFINITY);
        expect(gainToDb(-1)).toBe(Number.NEGATIVE_INFINITY);
    });
});

describe('formatGainDb', () => {
    it('reports 0.0 dB at unity gain', () => {
        expect(formatGainDb(1)).toBe('0.0');
    });

    it('reports -1.9 dB at a gain of 0.8, not the hand-rolled formulas the track and master strips used to compute', () => {
        // The track strip's old formula, `(gain - 0.8) * 40`, and the master
        // strip's old formula, `(masterGain / 80 - 1) * 12`, both reported
        // "0.0 dB" for their own 0.8 default. Neither is a real gain law.
        expect(formatGainDb(0.8)).toBe('-1.9');
    });

    it('reports the -∞ form at silence', () => {
        expect(formatGainDb(0)).toBe('-∞');
        expect(formatGainDb(-1)).toBe('-∞');
    });
});

describe('FADER_MAX_GAIN', () => {
    it('is +6 dB of headroom above unity, matching Ableton Live and Logic', () => {
        expect(FADER_HEADROOM_DB).toBe(6);
        expect(FADER_MAX_GAIN).toBeCloseTo(dbToGain(6), 10);
        expect(FADER_MAX_GAIN).toBeCloseTo(1.995_262_3, 6);
    });
});

describe('audio fader travel', () => {
    it('places unity at 70 percent while preserving true silence and the +6 dB endpoint', () => {
        expect(faderValueToPosition(0, 0, FADER_MAX_GAIN, 'gain')).toBe(0);
        expect(faderValueToPosition(1, 0, FADER_MAX_GAIN, 'gain')).toBeCloseTo(0.7, 12);
        expect(faderValueToPosition(FADER_MAX_GAIN, 0, FADER_MAX_GAIN, 'gain')).toBe(1);
        expect(faderPositionToValue(0.7, 0, FADER_MAX_GAIN, 'gain')).toBeCloseTo(1, 12);
    });

    it('uses the same unity position for a decibel range without changing either bound', () => {
        expect(faderValueToPosition(-70, -70, 6, 'decibels')).toBe(0);
        expect(faderValueToPosition(0, -70, 6, 'decibels')).toBeCloseTo(0.7, 12);
        expect(faderValueToPosition(6, -70, 6, 'decibels')).toBe(1);
        expect(faderPositionToValue(0.7, -70, 6, 'decibels')).toBeCloseTo(0, 12);
    });

    it('round-trips finite values monotonically on either side of unity', () => {
        for (const scale of ['gain', 'decibels'] as const) {
            const min = scale === 'gain' ? 0 : -70;
            const max = 6;
            const values =
                scale === 'gain' ? [0, 0.02, 0.2, 0.8, 1, 1.5, FADER_MAX_GAIN] : [-70, -48, -24, -6, 0, 3, 6];
            const positions = values.map((value) => faderValueToPosition(value, min, max, scale));
            expect(positions).toEqual([...positions].sort((a, b) => a - b));
            for (const value of values) {
                const position = faderValueToPosition(value, min, max, scale);
                expect(faderPositionToValue(position, min, max, scale)).toBeCloseTo(value, 9);
            }
        }
    });

    it('keeps finite endpoints for nonfinite values and falls back to linear for invalid bounds', () => {
        expect(faderValueToPosition(Number.NaN, 0, FADER_MAX_GAIN, 'gain')).toBe(0);
        expect(faderValueToPosition(Number.POSITIVE_INFINITY, 0, FADER_MAX_GAIN, 'gain')).toBe(1);
        expect(faderValueToPosition(Number.NEGATIVE_INFINITY, -70, 6, 'decibels')).toBe(0);
        expect(faderPositionToValue(Number.NaN, 0, 2, 'gain')).toBe(0);
        expect(faderValueToPosition(1, 1, 1, 'gain')).toBe(0);
    });

    it('leaves the default linear mapping unchanged', () => {
        expect(faderValueToPosition(0, -70, 6)).toBeCloseTo(70 / 76, 12);
        expect(faderPositionToValue(0.5, -70, 6)).toBe(-32);
    });
});

describe('clampFaderGain', () => {
    it('no longer clamps 1.5 down to unity — it sits inside the +6 dB headroom', () => {
        expect(clampFaderGain(1.5)).toBe(1.5);
    });

    it('clamps a value past the +6 dB ceiling to the ceiling, not to 1', () => {
        expect(clampFaderGain(2.5)).toBeCloseTo(FADER_MAX_GAIN, 10);
    });

    it('floors negative gain at 0', () => {
        expect(clampFaderGain(-0.5)).toBe(0);
    });
});

describe('gainLaneLevelLaw', () => {
    it('states the ceiling of a lane bounded at the fader maximum as the exact fader headroom', () => {
        // gainToDb(FADER_MAX_GAIN) round-trips to 5.999999999999998, which refused the +6 dB the
        // fader itself offers (#4964); the ceiling must be the headroom constant, as TRACK_FADER_LAW states it.
        expect(gainLaneLevelLaw({ minValue: 0, maxValue: FADER_MAX_GAIN }).ceilingDb).toBe(FADER_HEADROOM_DB);
    });

    it('admits +6 dB on that lane and resolves it to exactly the fader maximum the mixer tops out at', () => {
        const resolved = resolveLevelArgument(
            { absoluteDb: FADER_HEADROOM_DB },
            0,
            gainLaneLevelLaw({ minValue: 0, maxValue: FADER_MAX_GAIN })
        );
        expect(resolved).toEqual({ ok: true, linear: FADER_MAX_GAIN });
    });

    it('refuses a level past the +6 dB ceiling on that lane', () => {
        const resolved = resolveLevelArgument(
            { absoluteDb: 6.01 },
            0,
            gainLaneLevelLaw({ minValue: 0, maxValue: FADER_MAX_GAIN })
        );
        expect(resolved.ok).toBe(false);
    });
});

describe('sendPositionToLevel', () => {
    it('puts unity gain at the top of the control travel', () => {
        expect(sendPositionToLevel(100)).toBe(1);
    });

    it('closes the send completely at the bottom of the travel', () => {
        // A hard zero, not dbToGain(-60): removeSend semantics key off level > 0.
        expect(sendPositionToLevel(0)).toBe(0);
    });

    it('spends the travel evenly in decibels rather than in amplitude', () => {
        // The defect FX-7 names: a linear law put position 50 at 0.5 (-6 dB),
        // burning half the travel on the top 6 dB. Midway is now -30 dB.
        expect(gainToDb(sendPositionToLevel(50))).toBeCloseTo(-30, 6);
        expect(sendPositionToLevel(50)).toBeCloseTo(0.0316227766, 8);
        expect(gainToDb(sendPositionToLevel(25))).toBeCloseTo(-45, 6);
        expect(gainToDb(sendPositionToLevel(75))).toBeCloseTo(-15, 6);
    });

    it('clamps positions outside the control range', () => {
        expect(sendPositionToLevel(140)).toBe(1);
        expect(sendPositionToLevel(-20)).toBe(0);
    });

    it('is monotonically increasing across the travel', () => {
        let previous = -1;
        for (let position = 0; position <= 100; position++) {
            const level = sendPositionToLevel(position);
            expect(level).toBeGreaterThan(previous);
            previous = level;
        }
    });
});

describe('levelToSendPosition', () => {
    it('round-trips every control position back to itself', () => {
        for (let position = 1; position <= 100; position++) {
            expect(levelToSendPosition(sendPositionToLevel(position))).toBeCloseTo(position, 10);
        }
    });

    it('displays silence at the bottom of the travel', () => {
        expect(levelToSendPosition(0)).toBe(0);
    });

    it('displays unity at the top of the travel', () => {
        expect(levelToSendPosition(1)).toBe(100);
    });

    it('pins an imported over-unity level at the top instead of overshooting', () => {
        expect(levelToSendPosition(4)).toBe(100);
    });

    it('pins a level below the floor at the bottom instead of going negative', () => {
        // -80 dB is past SEND_MIN_DB, so it has no position on the control.
        expect(levelToSendPosition(dbToGain(SEND_MIN_DB - 20))).toBe(0);
    });
});

describe('toStereoPan', () => {
    it('maps the stored pan scale onto the node scale at its extremes and centre', () => {
        expect(toStereoPan(-PAN_SCALE_MAX)).toBe(-1);
        expect(toStereoPan(0)).toBe(0);
        expect(toStereoPan(PAN_SCALE_MAX)).toBe(1);
    });

    it('divides by 50, the exact arithmetic the strips previously restated', () => {
        expect(toStereoPan(25)).toBe(0.5);
        expect(toStereoPan(-25)).toBe(-0.5);
        expect(toStereoPan(10)).toBeCloseTo(0.2, 12);
    });

    it('clamps a stored pan past the scale rather than overdriving the node', () => {
        expect(toStereoPan(80)).toBe(1);
        expect(toStereoPan(-80)).toBe(-1);
    });
});

describe('fromStereoPan', () => {
    it('round-trips every node pan value back to its stored position and home', () => {
        for (let nodePan = -1; nodePan <= 1; nodePan += 0.05) {
            expect(toStereoPan(fromStereoPan(nodePan))).toBeCloseTo(nodePan, 10);
        }
    });

    it('multiplies by 50, the inverse of the strip conversion', () => {
        expect(fromStereoPan(0.5)).toBe(25);
        expect(fromStereoPan(-0.5)).toBe(-25);
    });

    it('clamps a node pan past ±1 to the stored scale', () => {
        expect(fromStereoPan(1.5)).toBe(PAN_SCALE_MAX);
        expect(fromStereoPan(-1.5)).toBe(-PAN_SCALE_MAX);
    });
});

describe('METER_FLOOR_DB', () => {
    it('is the display floor, numerically equal to but contractually distinct from SEND_MIN_DB', () => {
        // Same number, two contracts: how far down a meter draws vs where a
        // send control's travel bottoms out. The equality is asserted so a
        // deliberate future divergence is a conscious edit, not drift.
        expect(METER_FLOOR_DB).toBe(-60);
        expect(METER_FLOOR_DB).toBe(SEND_MIN_DB);
    });
});

describe('refusal reason keeps the value and the bound distinct', () => {
    it.each<{ name: string; argument: LevelArgument; law: LevelLaw; reason: string }>([
        {
            name: 'a clear overshoot reads at one decimal',
            argument: { absoluteDb: 9.5 },
            law: TRACK_FADER_LAW,
            reason: "9.5 dB is above this control's ceiling of 6.0 dB.",
        },
        {
            name: 'a fader gain of 2 shows two decimals',
            argument: { absoluteDb: gainToDb(2) },
            law: TRACK_FADER_LAW,
            reason: "6.02 dB is above this control's ceiling of 6.0 dB.",
        },
        {
            name: 'a clip gain just past 2 shows three decimals',
            argument: { absoluteDb: gainToDb(2.001) },
            law: CLIP_GAIN_LAW,
            reason: "6.025 dB is above this control's ceiling of 6.02 dB.",
        },
        {
            name: 'a send just past unity shows three decimals',
            argument: { absoluteDb: gainToDb(1.0001) },
            law: SEND_LEVEL_LAW,
            reason: "0.001 dB is above this control's ceiling of 0.0 dB.",
        },
        {
            name: 'a send indistinguishable from the ceiling names it as just above',
            argument: { absoluteDb: 0.0003 },
            law: SEND_LEVEL_LAW,
            reason: "A level just above this control's ceiling of 0.0 dB.",
        },
        {
            name: 'a clip gain that differs from its ceiling at one decimal still states the ceiling at two',
            argument: { absoluteDb: gainToDb(2.01) },
            law: CLIP_GAIN_LAW,
            reason: "6.1 dB is above this control's ceiling of 6.02 dB.",
        },
        {
            name: 'a clip gain just past its ceiling reads beyond the ceiling shown rounded down',
            argument: { absoluteDb: 6.0207 },
            law: CLIP_GAIN_LAW,
            reason: "6.021 dB is above this control's ceiling of 6.02 dB.",
        },
        {
            name: 'a fader indistinguishable from the floor names it as just below',
            argument: { absoluteDb: -60.0003 },
            law: TRACK_FADER_LAW,
            reason: "A level just below this control's floor of -60.0 dB.",
        },
        {
            name: 'a fader whose two-decimal text collides with the floor shows three decimals',
            argument: { absoluteDb: -60.004 },
            law: TRACK_FADER_LAW,
            reason: "-60.004 dB is below this control's floor of -60.0 dB.",
        },
        {
            name: 'a ceiling whose nearest rounding lies above it is shown rounded down',
            argument: { absoluteDb: 6.03 },
            law: { floorDb: SEND_MIN_DB, ceilingDb: 6.0249, unity: 1 },
            reason: "6.03 dB is above this control's ceiling of 6.024 dB.",
        },
        {
            name: 'a floor whose nearest rounding lies below it is shown rounded up',
            argument: { absoluteDb: -60.01 },
            law: { floorDb: -59.9949, ceilingDb: 6, unity: 1 },
            reason: "-60.0 dB is below this control's floor of -59.994 dB.",
        },
        {
            name: 'a fader whose one-decimal text collides with the floor shows two decimals',
            argument: { absoluteDb: -60.04 },
            law: TRACK_FADER_LAW,
            reason: "-60.04 dB is below this control's floor of -60.0 dB.",
        },
    ])('$name', ({ argument, law, reason }) => {
        expect(resolveLevelArgument(argument, 0.8, law)).toEqual({ ok: false, reason });
    });

    it('admits a level exactly at the ceiling or the floor', () => {
        expect(resolveLevelArgument({ absoluteDb: TRACK_FADER_LAW.ceilingDb }, 0.8, TRACK_FADER_LAW).ok).toBe(true);
        expect(resolveLevelArgument({ absoluteDb: TRACK_FADER_LAW.floorDb }, 0.8, TRACK_FADER_LAW).ok).toBe(true);
    });
});

describe('describeLinearCeilingRefusal', () => {
    it.each([
        {
            name: 'one ulp above the fader maximum, which reads as the ceiling at every precision',
            linear: nextUp(FADER_MAX_GAIN),
            reason: "A level just above this control's ceiling of 6.0 dB.",
        },
        {
            name: 'a hundredth above the fader maximum',
            linear: FADER_MAX_GAIN + 0.01,
            reason: "6.04 dB is above this control's ceiling of 6.0 dB.",
        },
        {
            name: 'a clear overshoot',
            linear: 3,
            reason: "9.5 dB is above this control's ceiling of 6.0 dB.",
        },
    ])('names the ceiling for $name', ({ linear, reason }) => {
        expect(linear).toBeGreaterThan(FADER_MAX_GAIN);
        expect(describeLinearCeilingRefusal(linear, TRACK_FADER_LAW)).toBe(reason);
    });

    it.each([
        {
            name: 'one ulp above the clip maximum',
            linear: nextUp(CLIP_MAX_GAIN),
            law: CLIP_GAIN_LAW,
            maxGain: CLIP_MAX_GAIN,
        },
    ])(
        'names a ceiling that is not a whole tenth rounded toward the admitted side for $name',
        ({ linear, law, maxGain }) => {
            expect(linear).toBeGreaterThan(maxGain);
            expect(describeLinearCeilingRefusal(linear, law)).toBe(
                "6.021 dB is above this control's ceiling of 6.02 dB."
            );
        }
    );
});

describe('relative level identity', () => {
    it.each([0.3, 0.0123, 0.5, 1])('preserves %s exactly for either signed zero', (current) => {
        for (const deltaDb of [0, -0]) {
            expect(resolveLevelArgument({ deltaDb }, current, TRACK_FADER_LAW)).toEqual({ ok: true, linear: current });
        }
    });

    it('preserves validation and does not absorb a representable nonzero change', () => {
        for (const current of [0, Number.NaN, Number.POSITIVE_INFINITY, 0.0001, 3]) {
            expect(resolveLevelArgument({ deltaDb: 0 }, current, TRACK_FADER_LAW).ok).toBe(false);
        }
        expect(resolveLevelArgument({ deltaDb: Number.NaN }, 0.3, TRACK_FADER_LAW).ok).toBe(false);
        expect(resolveLevelFields({ linear: 0.3, deltaDb: 0 }, 0.3, TRACK_FADER_LAW).ok).toBe(false);
        const tiny = resolveLevelArgument({ deltaDb: 1e-12 }, 0.3, TRACK_FADER_LAW);
        expect(tiny.ok).toBe(true);
        expect(tiny).not.toEqual({ ok: true, linear: 0.3 });
        expect(resolveLevelArgument({ linear: 0.3 }, 0.5, TRACK_FADER_LAW)).toEqual({ ok: true, linear: 0.3 });
        expect(resolveLevelArgument({ absoluteDb: 0 }, 0.3, TRACK_FADER_LAW)).toEqual({ ok: true, linear: 1 });
    });
});

describe('project pan law math', () => {
    it('exports the supported pan law options, default, and 5 ms glide time constant', () => {
        expect(PAN_LAW_OPTIONS).toEqual([0, -3, -4.5, -6]);
        expect(DEFAULT_PAN_LAW_DB).toBe(-3);
        expect(PAN_LAW_GLIDE_TIME_CONSTANT_SECONDS).toBe(0.005);
    });

    it('validates pan law choices strictly while accepting signed zero', () => {
        for (const valid of [0, -0, -3, -4.5, -6]) {
            expect(isPanLawDb(valid)).toBe(true);
        }
        for (const invalid of [-1.5, -2, -12, 3, '0', '-3', null, undefined, Number.NaN, {}]) {
            expect(isPanLawDb(invalid)).toBe(false);
        }
    });

    it.each([
        // lawDb, pan, expectedCompensationGain
        [0, -1, 1],
        [0, -0.5, dbToGain(3 * Math.SQRT1_2)],
        [0, 0, dbToGain(3)],
        [0, 0.5, dbToGain(3 * Math.SQRT1_2)],
        [0, 1, 1],
        [-3, -1, 1],
        [-3, -0.5, 1],
        [-3, 0, 1],
        [-3, 0.5, 1],
        [-3, 1, 1],
        [-4.5, -1, 1],
        [-4.5, -0.5, dbToGain(-1.5 * Math.SQRT1_2)],
        [-4.5, 0, dbToGain(-1.5)],
        [-4.5, 0.5, dbToGain(-1.5 * Math.SQRT1_2)],
        [-4.5, 1, 1],
        [-6, -1, 1],
        [-6, -0.5, dbToGain(-3 * Math.SQRT1_2)],
        [-6, 0, dbToGain(-3)],
        [-6, 0.5, dbToGain(-3 * Math.SQRT1_2)],
        [-6, 1, 1],
    ] as const)(
        'computes panLawCompensationGain(%s, %s) matching centerDeltaDb * cos(pan * pi/2)',
        (lawDb, pan, expected) => {
            expect(panLawCompensationGain(pan, lawDb)).toBeCloseTo(expected, 12);
        }
    );

    it.each(PAN_LAW_OPTIONS)('matches center (pan = 0) W3C dual-mono and stereo gains under %s dB', (lawDb) => {
        const comp = panLawCompensationGain(0, lawDb);
        const [lToL, rToL, lToR, rToR] = panLawStereoGains(0, lawDb);

        expect(lToL + rToL).toBeCloseTo(comp, 12);
        expect(lToR + rToR).toBeCloseTo(comp, 12);
        expect(0.8 * lToL + 0.2 * rToL).toBeCloseTo(0.8 * comp, 12);
        expect(0.8 * lToR + 0.2 * rToR).toBeCloseTo(0.2 * comp, 12);
    });

    it.each(PAN_LAW_OPTIONS.flatMap((lawDb) => [-1, -0.5].map((pan) => [lawDb, pan] as const)))(
        'matches left-panned W3C dual-mono gains under %s dB at pan %s',
        (lawDb, pan) => {
            const comp = panLawCompensationGain(pan, lawDb);
            const [lToL, rToL, lToR, rToR] = panLawStereoGains(pan, lawDb);
            const angle = (pan + 1) * (Math.PI / 2);

            expect(lToL + rToL).toBeCloseTo((1 + Math.cos(angle)) * comp, 12);
            expect(lToR + rToR).toBeCloseTo(Math.sin(angle) * comp, 12);
        }
    );

    it.each(PAN_LAW_OPTIONS.flatMap((lawDb) => [0.5, 1].map((pan) => [lawDb, pan] as const)))(
        'matches right-panned W3C dual-mono gains under %s dB at pan %s',
        (lawDb, pan) => {
            const comp = panLawCompensationGain(pan, lawDb);
            const [lToL, rToL, lToR, rToR] = panLawStereoGains(pan, lawDb);
            const angle = pan * (Math.PI / 2);

            expect(lToL + rToL).toBeCloseTo(Math.cos(angle) * comp, 12);
            expect(lToR + rToR).toBeCloseTo((1 + Math.sin(angle)) * comp, 12);
        }
    );

    it.each(PAN_LAW_OPTIONS)('routes hard-panned stereo signals cleanly under %s dB', (lawDb) => {
        const [lToLLeft, rToLLeft, lToRLeft, rToRLeft] = panLawStereoGains(-1, lawDb);
        expect(0.8 * lToLLeft + 0.2 * rToLLeft).toBeCloseTo(1.0, 12);
        expect(0.8 * lToRLeft + 0.2 * rToRLeft).toBeCloseTo(0.0, 12);

        const [lToLRight, rToLRight, lToRRight, rToRRight] = panLawStereoGains(1, lawDb);
        expect(0.8 * lToLRight + 0.2 * rToLRight).toBeCloseTo(0.0, 12);
        expect(0.8 * lToRRight + 0.2 * rToRRight).toBeCloseTo(1.0, 12);
    });
});
