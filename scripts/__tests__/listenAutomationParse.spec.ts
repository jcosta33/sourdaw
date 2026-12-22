import { describe, expect, it } from 'vitest';

import { parseScenario } from '../listening/scenario.ts';

const AMBER = 'demo-amber-crumb';
const NEBULA = 'demo-nebula-drift';

const MIX = { kind: 'capture', id: 'mix', capture: { kind: 'export', range: 'song' } };
const LOOP_STEPS = [
    { kind: 'setLoop', startBar: 3, endBar: 7 },
    { kind: 'capture', id: 'mix', capture: { kind: 'export', range: 'loop' } },
];
const live = (fromBar?: number) => ({
    kind: 'capture',
    id: 'mix',
    capture: { kind: 'loopback', seconds: 8, ...(fromBar === undefined ? {} : { fromBar }) },
});

const CHANGE = {
    kind: 'change',
    id: 'moved',
    capture: 'mix',
    metric: 'levelDb',
    bpm: 120,
    before: [8, 12],
    after: [12, 16],
    expected: 6,
    tolerance: 1,
};
const STEP = {
    kind: 'step',
    id: 'jumped',
    capture: 'mix',
    metric: 'centroidOctaves',
    bpm: 120,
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
    withinBeats: { bpm: 120, from: 8, to: 16 },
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
        ['a missing bpm', { ...CHANGE, bpm: undefined }, '/expectations/0/bpm: is required'],
        ['a step that could pass unmoved', { ...STEP, tolerance: 1 }, '/expectations/0/tolerance'],
        ['an offset reaching the region edge', { ...STEP, maxOffsetMs: 1000 }, '/expectations/0/maxOffsetMs'],
        ['both report windows', { ...REPORT, aroundSeam: SEAM }, 'exactly one of aroundSeam and withinBeats'],
        ['neither report window', { ...REPORT, withinBeats: undefined }, 'exactly one of aroundSeam and withinBeats'],
        ['a reference with withinBeats', { ...REPORT, reference: 'mix' }, '/expectations/0/reference'],
        ['a reversed report window', { ...REPORT, withinBeats: { bpm: 120, from: 16, to: 8 } }, 'withinBeats/to'],
        ['an unknown window key', { ...REPORT, withinBeats: { bpm: 120, from: 8, to: 9, at: 1 } }, 'withinBeats/at'],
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

    it('still refuses a step expecting 0', () => {
        expect(errorsOf({ ...STEP, expected: 0 })).toContain('/expectations/0/tolerance');
    });

    it('still refuses a pass/fail discontinuity check on a demo and points to both reports', () => {
        const errors = errorsOf({ kind: 'absent', id: 'clean', capture: 'mix', event: 'discontinuities' });

        expect(errors).toContain('cannot pass or fail');
        expect(errors).toContain('withinBeats');
    });
});

describe('beat windows against the steps', () => {
    const early = { ...CHANGE, before: [4, 8] };

    it.each([
        ['a window before the loop start', early, LOOP_STEPS, 'starts before'],
        ['a step region before the loop start', { ...STEP, atBeat: 9 }, LOOP_STEPS, 'starts before'],
        [
            'a report window before the loop start',
            { ...REPORT, withinBeats: { bpm: 120, from: 7, to: 9 } },
            LOOP_STEPS,
            'starts before',
        ],
        ['a window past the loop end', { ...CHANGE, after: [20, 25] }, LOOP_STEPS, 'ends after the loop end (beat 24)'],
        ['a loop export with the loop off', CHANGE, [LOOP_STEPS[0]!, { kind: 'loopOff' }, LOOP_STEPS[1]!], '"mix"'],
        ['a live capture with no position', CHANGE, [live()], '"mix"'],
        ['a seek that Play has moved on from', CHANGE, [{ kind: 'seek', bar: 3 }, { kind: 'play' }, live()], '"mix"'],
        ['a seek that Stop has undone', CHANGE, [{ kind: 'seek', bar: 3 }, { kind: 'stop' }, live()], '"mix"'],
        ['a live window before the seek', early, [{ kind: 'seek', bar: 3 }, live()], 'starts before'],
        ['a live window past the loop end', { ...CHANGE, after: [20, 25] }, [LOOP_STEPS[0]!, live(3)], 'loop end'],
    ])('refuses %s', (_name, expectation, steps, message) => {
        expect(errorsOf(expectation, steps)).toContain(message);
    });

    it.each([
        ['a window ending on the loop end', { ...CHANGE, after: [20, 24] }, LOOP_STEPS],
        ['a song export counted from beat 0', early, [LOOP_STEPS[0]!, MIX]],
        [
            'a live capture counted from the last seek',
            CHANGE,
            [{ kind: 'seek', bar: 2 }, { kind: 'seek', bar: 3 }, live()],
        ],
        ['a live capture counted from fromBar', CHANGE, [live(3)]],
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
        [
            'a report window past beat 148',
            { ...REPORT, withinBeats: { bpm: 76, from: 148, to: 150 } },
            [MIX],
            'beat 148',
        ],
        ['a loop reaching bar 39', REPORT, [{ kind: 'setLoop', startBar: 1, endBar: 39 }, MIX], '/steps/0/endBar'],
        ['a seek past bar 38', REPORT, [{ kind: 'seek', bar: 39 }, MIX], '/steps/0/bar'],
        ['a capture from past bar 38', REPORT, [live(39)], '/steps/0/capture/fromBar'],
    ])('refuses %s', (_name, expectation, steps, message) => {
        expect(errorsOf(expectation, steps, NEBULA)).toContain(message);
    });

    it('leaves the same bars alone on a constant-tempo demo', () => {
        const steps = [{ kind: 'seek', bar: 60 }, MIX];

        expect(errorsOf({ ...late, after: [144, 152] }, steps, AMBER)).toBe('');
    });
});
