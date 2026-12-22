import { describe, expect, it } from 'vitest';

import { parseScenario } from '../listening/scenario.ts';

const AMBER = 'demo-amber-crumb';
const NEBULA = 'demo-nebula-drift';

const MIX = { kind: 'capture', id: 'mix', capture: { kind: 'export', range: 'song' } };
const LOOP_STEPS = [
    { kind: 'setLoop', startBar: 3, endBar: 7 },
    { kind: 'capture', id: 'mix', capture: { kind: 'export', range: 'loop' } },
];
function live(fromBar?: number) {
    const loopback = { kind: 'loopback', seconds: 8 };
    const capture = { kind: 'capture', id: 'mix', capture: loopback };
    if (fromBar === undefined) {
        return capture;
    }
    return { ...capture, capture: { ...loopback, fromBar } };
}

const CHANGE = {
    kind: 'change',
    id: 'moved',
    capture: 'mix',
    metric: 'levelDb',
    before: [8, 12],
    after: [12, 16],
    expected: 6,
    tolerance: 1,
};
const STEP = {
    kind: 'step',
    id: 'jumped',
    capture: 'mix',
    metric: 'levelDb',
    atBeat: 12,
    windowBeats: 2,
    expected: 1,
    tolerance: 0.2,
    maxOffsetMs: 30,
};
const REPORT = {
    kind: 'report',
    id: 'hits',
    capture: 'mix',
    event: 'clicks',
    withinBeats: { from: 8, to: 16 },
};
const SEAM = { periodBeats: 8, bpm: 120, index: 1, halfWidthSeconds: 0.5 };

function parse(expectation: object, steps: object[] = LOOP_STEPS, template = AMBER) {
    return parseScenario({
        schema: 'sourdaw.listening-scenario/v1',
        id: 'automation',
        description: 'automation',
        fixture: { kind: 'template', template },
        steps,
        expectations: [expectation],
    });
}

function errorsOf(expectation: object, steps?: object[], template?: string): string {
    const result = parse(expectation, steps, template);
    return result.ok ? '' : result.errors.join('\n');
}

describe('automation expectations', () => {
    it.each([
        ['change', CHANGE],
        ['step', STEP],
        ['report withinBeats', REPORT],
    ])('accepts and keeps a %s', (_name, expectation) => {
        const result = parse(expectation);

        expect(result.ok ? result.scenario.expectations[0] : result.errors).toEqual(expectation);
    });

    it.each([
        ['tolerance 0', { ...CHANGE, tolerance: 0 }, '/expectations/0/tolerance'],
        ['a step tolerance of 0', { ...STEP, tolerance: 0 }, '/expectations/0/tolerance'],
        ['a reversed window', { ...CHANGE, before: [12, 8] }, '/expectations/0/before/1'],
        ['windows in the wrong order', { ...CHANGE, before: [8, 13] }, '/expectations/0/after/0'],
        ['an unknown key', { ...CHANGE, seconds: 1 }, '/expectations/0/seconds: unknown key'],
        ['an unknown metric', { ...STEP, metric: 'lufs' }, '/expectations/0/metric'],
        ['a step that could pass unmoved', { ...STEP, tolerance: 1 }, '/expectations/0/tolerance'],
        ['an offset reaching the region edge', { ...STEP, maxOffsetMs: 1500 }, '/expectations/0/maxOffsetMs'],
        ['both report windows', { ...REPORT, aroundSeam: SEAM }, 'exactly one of aroundSeam and withinBeats'],
        ['neither report window', { ...REPORT, withinBeats: undefined }, 'exactly one of aroundSeam and withinBeats'],
        ['a reference with withinBeats', { ...REPORT, reference: 'mix' }, '/expectations/0/reference'],
        ['a reversed report window', { ...REPORT, withinBeats: { from: 16, to: 8 } }, 'withinBeats/to'],
        ['an unknown window key', { ...REPORT, withinBeats: { from: 8, to: 9, at: 1 } }, 'withinBeats/at'],
    ])('refuses %s', (_name, expectation, message) => {
        expect(errorsOf(expectation)).toContain(message);
    });

    it.each([
        ['as large as the change', 1.5, 1.5],
        ['larger than the change', 1.4, 1.5],
        ['larger than a falling change', -1.4, 1.5],
    ])('refuses a change tolerance %s, which a flat signal would pass', (_name, expected, tolerance) => {
        const errors = errorsOf({ ...CHANGE, expected, tolerance });

        expect(errors).toContain('/expectations/0/tolerance: must be below the expected step size');
    });

    it.each([
        ['a tolerance just below the change', 1.4, 1.39],
        ['a holds-steady check expecting 0', 0, 3],
    ])('accepts %s', (_name, expected, tolerance) => {
        expect(errorsOf({ ...CHANGE, expected, tolerance })).toBe('');
    });

    it('refuses a step expecting 0 at its size alone, as no tolerance could satisfy it', () => {
        const errors = errorsOf({ ...STEP, expected: 0 });

        expect(errors).toContain('/expectations/0/expected: a step needs a nonzero size');
        expect(errors).not.toContain('/expectations/0/tolerance');
    });

    it('refuses a centroid step, saying which change checks it instead', () => {
        const errors = errorsOf({ ...STEP, metric: 'centroidOctaves' });

        expect(errors).toContain('/expectations/0/metric: must be levelDb');
        expect(errors).toContain('use a change whose before window ends at the event');
        expect(errorsOf({ ...CHANGE, metric: 'centroidOctaves' })).toBe('');
    });

    it('still refuses a pass/fail discontinuity check on a demo and points to both reports', () => {
        const errors = errorsOf({ kind: 'absent', id: 'clean', capture: 'mix', event: 'discontinuities' });

        expect(errors).toContain('cannot pass or fail');
        expect(errors).toContain('withinBeats');
    });
});

describe('beat-timed placement', () => {
    const loopOffSteps = [LOOP_STEPS[0]!, { kind: 'loopOff' }, LOOP_STEPS[1]!];

    it.each([
        ['change', CHANGE],
        ['step', STEP],
        ['report withinBeats', REPORT],
    ])('refuses a %s on a live capture', (_name, expectation) => {
        const errors = errorsOf(expectation, [live(3)]);

        expect(errors).toContain('/expectations/0: needs an export capture');
    });

    it('points a live report to aroundSeam', () => {
        expect(errorsOf(REPORT, [live(3)])).toContain('aroundSeam');
    });

    it('places a loop export after loopOff on the last setLoop region', () => {
        expect(errorsOf(CHANGE, loopOffSteps)).toBe('');
        expect(errorsOf({ ...CHANGE, after: [20, 25] }, loopOffSteps)).toContain('ends after the loop end (beat 24)');
        expect(errorsOf({ ...CHANGE, before: [4, 8] }, loopOffSteps)).toContain('starts before');
    });

    it.each([
        ['change', { ...CHANGE, bpm: 120 }],
        ['step', { ...STEP, bpm: 120 }],
        ['report withinBeats', { ...REPORT, withinBeats: { bpm: 120, from: 8, to: 16 } }],
    ])('refuses a bpm on a %s as an unknown key', (_name, expectation) => {
        expect(errorsOf(expectation)).toContain('bpm: unknown key');
    });

    // A step offset may not reach a side's length, so this limit pins each fixture's tempo.
    it.each([
        ['demo-amber-crumb', 714, 715],
        ['demo-concrete-pulse', 454, 455],
        ['demo-glass-canopy', 810, 811],
        ['demo-nebula-drift', 789, 790],
    ])('places beats on %s at its own tempo', (template, inside, outside) => {
        const step = { ...STEP, windowBeats: 1 };

        expect(errorsOf({ ...step, maxOffsetMs: inside }, LOOP_STEPS, template)).toBe('');
        expect(errorsOf({ ...step, maxOffsetMs: outside }, LOOP_STEPS, template)).toContain(
            '/expectations/0/maxOffsetMs'
        );
    });

    it('refuses a step offset finer than the timing resolves', () => {
        expect(errorsOf({ ...STEP, maxOffsetMs: 19 })).toContain(
            '/expectations/0/maxOffsetMs: must be at least 20: step timing resolves to about 20 ms'
        );
        expect(errorsOf({ ...STEP, maxOffsetMs: 20 })).toBe('');
    });

    it('places a loop export on the region set before it, not a later one', () => {
        const later = { kind: 'setLoop', startBar: 11, endBar: 15 };

        expect(errorsOf(CHANGE, [...LOOP_STEPS, later])).toBe('');
    });

    // 4.35 - 0.35 is 3.9999999999999996, a rounding error before the loop start at beat 4.
    it('accepts a step window a rounding error before the loop start, but not 0.01 beat early', () => {
        const steps = [{ kind: 'setLoop', startBar: 2, endBar: 3 }, LOOP_STEPS[1]!];
        const onStart = { ...STEP, atBeat: 4.35, windowBeats: 0.35, maxOffsetMs: 20 };

        expect(errorsOf(onStart, steps, 'demo-concrete-pulse')).toBe('');
        expect(errorsOf({ ...onStart, atBeat: 4.34 }, steps, 'demo-concrete-pulse')).toContain('starts before');
    });

    it.each([
        ['the loop end', 24, LOOP_STEPS, AMBER],
        ['beat 148', 148, [MIX], NEBULA],
    ])('accepts a window a rounding error past %s', (_name, end, steps, template) => {
        const past = { ...CHANGE, before: [end - 8, end - 4], after: [end - 4, end + 5e-10] };

        expect(errorsOf(past, steps, template)).toBe('');
    });

    it('lets a song export look past an earlier loop end', () => {
        expect(errorsOf({ ...CHANGE, after: [24, 32] }, [LOOP_STEPS[0]!, MIX])).toBe('');
    });

    it('refuses a beat-timed expectation on a fixture with no recorded tempo', () => {
        expect(errorsOf(CHANGE, [MIX], 'demo-unlisted')).toContain('no tempo is recorded for fixture demo-unlisted');
    });
});

describe('beat windows against the steps', () => {
    const early = { ...CHANGE, before: [4, 8] };

    it.each([
        ['a window before the loop start', early, LOOP_STEPS, 'starts before'],
        ['a step region before the loop start', { ...STEP, atBeat: 9 }, LOOP_STEPS, 'starts before'],
        [
            'a report window before the loop start',
            { ...REPORT, withinBeats: { from: 7, to: 9 } },
            LOOP_STEPS,
            'starts before',
        ],
        ['a window past the loop end', { ...CHANGE, after: [20, 25] }, LOOP_STEPS, 'ends after the loop end (beat 24)'],
        ['a loop export with no earlier setLoop', CHANGE, [LOOP_STEPS[1]!], 'needs an earlier setLoop'],
    ])('refuses %s', (_name, expectation, steps, message) => {
        expect(errorsOf(expectation, steps)).toContain(message);
    });

    it.each([
        ['a window ending on the loop end', { ...CHANGE, after: [20, 24] }, LOOP_STEPS],
        ['a song export counted from beat 0', early, [LOOP_STEPS[0]!, MIX]],
    ])('accepts %s', (_name, expectation, steps) => {
        expect(errorsOf(expectation, steps)).toBe('');
    });
});

describe('constant tempo on Nebula Drift, which changes tempo and meter at beat 148', () => {
    const late = { ...CHANGE, before: [140, 144], after: [144, 148] };

    it('accepts a window ending at beat 148 and a loop ending at bar 38', () => {
        const steps = [
            { kind: 'setLoop', startBar: 34, endBar: 38 },
            { kind: 'capture', id: 'mix', capture: { kind: 'export', range: 'loop' } },
        ];

        expect(errorsOf(late, steps, NEBULA)).toBe('');
    });

    it.each([
        ['a window past beat 148', { ...late, after: [144, 149] }, [MIX], 'beat 148'],
        ['a report window past beat 148', { ...REPORT, withinBeats: { from: 148, to: 150 } }, [MIX], 'beat 148'],
    ])('refuses %s', (_name, expectation, steps, message) => {
        expect(errorsOf(expectation, steps, NEBULA)).toContain(message);
    });

    const loopExport = { kind: 'capture', id: 'mix', capture: { kind: 'export', range: 'loop' } };
    // Bars 39 to 47 are beats 152 to 184, all past the change.
    const lateLoop = [{ kind: 'setLoop', startBar: 39, endBar: 47 }, loopExport];

    it('parses a loop past beat 148 that no beat-timed check looks into', () => {
        const threshold = { kind: 'threshold', id: 'loud', capture: 'mix', metric: 'integratedLufs', min: -30 };

        expect(errorsOf(threshold, lateLoop, NEBULA)).toBe('');
    });

    it('refuses a beat-timed check inside a loop past beat 148', () => {
        const inside = { ...CHANGE, before: [152, 156], after: [156, 184] };

        expect(errorsOf(inside, lateLoop, NEBULA)).toContain('ends after beat 148');
    });

    it('accepts a window ending by beat 148 in a loop that runs past it', () => {
        const steps = [{ kind: 'setLoop', startBar: 37, endBar: 47 }, loopExport];

        expect(errorsOf({ ...CHANGE, before: [144, 146], after: [146, 148] }, steps, NEBULA)).toBe('');
    });

    it('accepts a window past beat 148 on a constant-tempo demo', () => {
        expect(errorsOf({ ...late, after: [144, 152] }, [MIX], AMBER)).toBe('');
    });
});
