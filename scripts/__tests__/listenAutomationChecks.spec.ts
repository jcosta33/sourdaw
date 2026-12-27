import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { analyzeSignal } from '../listening/analyze.ts';
import { measureAutomation } from '../listening/automationMetrics.ts';
import { measureClicks, measureDiscontinuities } from '../listening/clickMetrics.ts';
import { writeWav } from '../listening/readWav.ts';
import { describeBeatReport } from '../listening/reportExpectation.ts';
import { analyzeCaptureFile, runListen } from '../listening/runListen.ts';
import { parseScenario } from '../listening/scenario.ts';

import { noise, SAMPLE_RATE, secondsToSample, sine } from './helpers/listenSignals.ts';

// The fixture, demo-amber-crumb, plays at 84 BPM: 1.4 beats last one second, so beat 2.8 of a song
// export is 2 s into the capture.
const EXPORT_STEPS = [{ kind: 'capture', id: 'mix', capture: { kind: 'export', range: 'song' } }];
const CHANGE = { kind: 'change', id: 'moved', capture: 'mix', before: [0, 2.8], after: [2.8, 5.6] };
const STEP = { kind: 'step', id: 'jumped', capture: 'mix', atBeat: 2.8, windowBeats: 1.4 };

let work: string;

beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'listen-automation-'));
});

afterEach(() => {
    rmSync(work, { recursive: true, force: true });
});

function writeInputs(
    channels: Float32Array[],
    expectations: object[],
    steps: object[] = EXPORT_STEPS,
    template = 'demo-amber-crumb'
) {
    const scenario = join(work, 'scenario.json');
    const input = join(work, 'capture.wav');
    writeFileSync(
        scenario,
        JSON.stringify({
            schema: 'sourdaw.listening-scenario/v1',
            id: 'automation',
            description: 'automation checks on a synthetic signal',
            fixture: { kind: 'template', template },
            steps,
            expectations,
        })
    );
    writeFileSync(input, writeWav({ sampleRate: SAMPLE_RATE, channels, format: 'float32' }));
    return { scenario, input, out: join(work, 'out') };
}

function judge(channels: Float32Array[], expectation: object, steps?: object[], template?: string) {
    const { scenario, input, out } = writeInputs(channels, [expectation], steps, template);
    const analysis = analyzeCaptureFile({
        input,
        out,
        reference: null,
        referenceCapture: null,
        scenario,
        capture: 'mix',
        title: null,
    });
    const result = analysis.results.find((entry) => entry.kind !== 'absent')!;
    return { ...result, exitCode: analysis.exitCode };
}

/** `signal` multiplied by a gain that depends on the time in seconds. */
function shaped(signal: Float32Array, gainAt: (seconds: number) => number): Float32Array {
    return Float32Array.from(signal, (value, index) => value * gainAt(index / SAMPLE_RATE));
}

const stepGain = (atSeconds: number) => (seconds: number) => (seconds < atSeconds ? 1 : 2);

/** A linear gain ramp from 1 to 2 over the whole step region, 1 s to 3 s. */
const rampGain = (seconds: number) => 1 + Math.min(1, Math.max(0, (seconds - 1) / 2));

/** 16th notes at 120 BPM: 75 ms sounding, 50 ms digitally silent. */
const gate = (seconds: number) => (seconds % 0.125 < 0.075 ? 1 : 0);

/** The same rhythm with gaps 20 dB down instead of silent. */
const shallowGate = (seconds: number) => (gate(seconds) === 1 ? 1 : 0.1);

/** A one-pole lowpass whose cutoff is `cutoffAt(seconds)`. */
function lowpassed(source: Float32Array, cutoffAt: (seconds: number) => number): Float32Array {
    let state = 0;
    return Float32Array.from(source, (value, index) => {
        const coefficient = 1 - Math.exp((-2 * Math.PI * cutoffAt(index / SAMPLE_RATE)) / SAMPLE_RATE);
        state += coefficient * (value - state);
        return state;
    });
}

const cutoffStep = (atSeconds: number) => (seconds: number) => (seconds < atSeconds ? 500 : 1000);

const tone = () => sine(4, 440, 0.25);
const hiss = () => noise(4, 0.5, 11);
/** A step verdict whose only failure is the spread of the level around its two levels. */
const ONLY_UNSTEADY = /failed: too unsteady to place a step [^;]*: use change$/u;

describe('change in level', () => {
    const doubled = () => shaped(tone(), stepGain(2));

    it('measures a doubled amplitude as +6.02 dB', () => {
        const result = judge([doubled()], { ...CHANGE, metric: 'levelDb', expected: 6.02, tolerance: 0.05 });

        expect(result.message).toContain('+6.02 dB');
        expect(result).toMatchObject({ status: 'pass', exitCode: 0 });
    });

    it('fails when the measured change is outside the tolerance, naming both window levels', () => {
        const result = judge([doubled()], { ...CHANGE, metric: 'levelDb', expected: 0, tolerance: 0.5 });

        expect(result).toMatchObject({ status: 'fail', exitCode: 1 });
        expect(result.message).toMatch(/before -15\.05 dBFS, after -9\.03 dBFS/u);
        expect(result.message).toContain('expected 0 +/- 0.5 dB');
    });

    it('measures a change that lives only in the side signal', () => {
        const left = doubled();
        const right = shaped(left, () => -1);

        const result = judge([left, right], { ...CHANGE, metric: 'levelDb', expected: 6.02, tolerance: 0.05 });

        expect(result.status).toBe('pass');
    });
});

describe('change in spectral centroid', () => {
    const centroid = { ...CHANGE, metric: 'centroidOctaves' };

    it('reads a doubled lowpass cutoff as a rise in octaves', () => {
        const result = judge([lowpassed(hiss(), cutoffStep(2))], { ...centroid, expected: 0.7, tolerance: 0.15 });

        expect(result.status).toBe('pass');
        expect(result.message).toMatch(/before \d+(\.\d+)? Hz, after \d+(\.\d+)? Hz/u);
    });

    it('measures a cutoff change carrying a constant DC offset, and not one 0.05 octaves off', () => {
        const signal = Float32Array.from(lowpassed(hiss(), cutoffStep(2)), (value) => value + 0.2);

        const right = judge([signal], { ...centroid, expected: 0.74, tolerance: 0.02 });
        const wrong = judge([signal], { ...centroid, expected: 0.69, tolerance: 0.02 });

        expect(right.status).toBe('pass');
        expect(wrong.status).toBe('fail');
    });

    it('measures a cutoff change under gating with a noise floor in its gaps, and not one 0.05 octaves off', () => {
        const gated = shaped(lowpassed(hiss(), cutoffStep(2)), gate);
        const floor = noise(4, 0.0002, 5);
        const signal = Float32Array.from(gated, (value, index) => value + floor[index]!);

        const right = judge([signal], { ...centroid, expected: 0.71, tolerance: 0.02 });
        const wrong = judge([signal], { ...centroid, expected: 0.76, tolerance: 0.02 });

        expect(right.status).toBe('pass');
        expect(wrong.status).toBe('fail');
    });

    it('does not let a pure gain change move the centroid', () => {
        const half = lowpassed(noise(2, 0.25, 7), () => 800);
        const signal = new Float32Array(half.length * 2);
        signal.set(half, 0);
        signal.set(
            shaped(half, () => 2),
            half.length
        );

        const result = judge([signal], { ...centroid, expected: 0, tolerance: 0.001 });

        expect(result.status).toBe('pass');
    });
});

describe('windows that prove nothing never pass', () => {
    const anyChange = { expected: 0, tolerance: 1000 };

    it.each(['levelDb', 'centroidOctaves'])('fails a digitally silent %s window', (metric) => {
        const signal = shaped(tone(), (seconds) => (seconds < 2 ? 0 : 1));

        const result = judge([signal], { ...CHANGE, metric, ...anyChange });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('below -100 dBFS');
        expect(result.message).not.toMatch(/NaN|Infinity/u);
    });

    it('fails a window past the end of the capture', () => {
        const result = judge([sine(3, 440, 0.25)], { ...CHANGE, metric: 'levelDb', ...anyChange });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('outside the captured audio');
    });

    it('fails a window shorter than one analysis frame', () => {
        const result = judge([tone()], {
            ...CHANGE,
            metric: 'levelDb',
            before: [0, 0.05],
            after: [2.8, 5.6],
            ...anyChange,
        });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('frame');
    });

    it('fails a window holding a non-finite sample', () => {
        const signal = tone();
        signal[secondsToSample(1)] = Number.NaN;

        const result = judge([signal], { ...CHANGE, metric: 'levelDb', ...anyChange });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('non-finite');
    });

    it('fails a step over digital silence', () => {
        const result = judge([new Float32Array(secondsToSample(4))], {
            ...STEP,
            metric: 'levelDb',
            expected: 1,
            tolerance: 0.5,
            maxOffsetMs: 30,
        });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('below -100 dBFS');
        expect(result.message).not.toMatch(/NaN|Infinity/u);
    });

    it('fails a step region that runs past the end of the capture', () => {
        const result = judge([sine(2.5, 440, 0.25)], {
            ...STEP,
            metric: 'levelDb',
            expected: 6,
            tolerance: 0.5,
            maxOffsetMs: 30,
        });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('outside the captured audio');
    });
});

describe('step in level', () => {
    const level = { ...STEP, metric: 'levelDb', expected: 6.02, tolerance: 0.3, maxOffsetMs: 30 };

    it('passes a true step at the predicted beat', () => {
        const result = judge([shaped(tone(), stepGain(2))], level);

        expect(result).toMatchObject({ status: 'pass', exitCode: 0 });
        expect(result.message).toContain('split at 2.000 s');
    });

    it('fails the same step 200 ms late on its offset', () => {
        const result = judge([shaped(tone(), stepGain(2.2))], { ...level, tolerance: 2 });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('offset +200');
        expect(result.message).toContain('failed: offset');
    });

    it('fails a linear ramp of equal total change as a ramp', () => {
        const result = judge([shaped(tone(), rampGain)], { ...level, tolerance: 6, maxOffsetMs: 200 });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('failed: ramp');
        expect(result.message).toContain('straight line');
    });

    it('fails a flat signal', () => {
        const result = judge([tone()], level);

        expect(result.status).toBe('fail');
        expect(result.message).toContain('change');
    });

    // Frames shorter than the gate period read its gaps as noise, so gated material needs a wider budget.
    const gated = { ...level, tolerance: 0.5, maxOffsetMs: 70 };

    // Each outer half is half as long as a side, so it cuts the gate mid-cycle and needs 1 dB.
    const halved = { ...gated, tolerance: 1 };

    it('refuses a step under 16th-note gating with 20 dB gaps, which change measures', () => {
        const signal = shaped(tone(), (seconds) => shallowGate(seconds) * stepGain(2)(seconds));

        const result = judge([signal], halved);
        const change = judge([signal], { ...CHANGE, metric: 'levelDb', expected: 6.02, tolerance: 0.1 });

        expect(result.message).toContain('split at 2.000 s');
        expect(result.message).toMatch(ONLY_UNSTEADY);
        expect(change.status).toBe('pass');
    });

    it('fails that gated signal without its step at the same 1 dB tolerance', () => {
        const result = judge([shaped(tone(), shallowGate)], halved);

        expect(result.status).toBe('fail');
        expect(result.message).toMatch(/failed: .*change \(/u);
    });

    it('fails a gated signal that never changes level', () => {
        const result = judge([shaped(tone(), shallowGate)], gated);

        expect(result.status).toBe('fail');
    });

    it('cannot place a step under gating with digitally silent gaps, and fails on its offset', () => {
        const signal = shaped(tone(), (seconds) => gate(seconds) * stepGain(2)(seconds));

        const result = judge([signal], gated);

        expect(result.status).toBe('fail');
        expect(result.message).toContain('failed: offset');
    });

    /** A ramp from 1 to 2 lasting `length` seconds, centred on beat 2.8. */
    const shortRamp = (length: number) => (seconds: number) =>
        1 + Math.min(1, Math.max(0, (seconds - 2) / length + 0.5));

    it('refuses a ramp of a quarter of the region on its inner halves, and one of half as a ramp', () => {
        expect(judge([shaped(tone(), shortRamp(0.5))], gated).message).toContain('inner-half change (');
        expect(judge([shaped(tone(), shortRamp(1))], gated).message).toContain('ramp');
    });

    it('cannot tell a ramp of a tenth of the region from a step', () => {
        expect(judge([shaped(tone(), shortRamp(0.2))], gated).status).toBe('pass');
    });

    // 2.75 dB of jump and 2.25 dB of drift per 2-beat side: the sides average 5 dB apart, the levels at the event less.
    it.each([1, -1])(
        'does not pass a jump of under half the step carried there by drift (direction %d)',
        (direction) => {
            const atSeconds = (4 * 60) / 84;
            const sideSeconds = (2 * 60) / 84;
            const signal = shaped(sine(6, 440, 0.05), (seconds) => {
                const drift = (2.25 * (seconds - atSeconds)) / sideSeconds;
                const jump = seconds < atSeconds ? 0 : 2.75;
                return 10 ** ((direction * (drift + jump)) / 20);
            });
            const step = { ...STEP, metric: 'levelDb', atBeat: 4, windowBeats: 2, maxOffsetMs: 30 };

            const result = judge([signal], { ...step, expected: direction * 6, tolerance: 1 });

            expect(result.status).toBe('fail');
            expect(result.message).toMatch(/failed: inner-half change \([+-]\d\.\d\d dB\)$/u);
        }
    );
});

describe('step on unsteady material', () => {
    const BEAT_SECONDS = 60 / 84;
    const AT_SECONDS = 4 * BEAT_SECONDS;
    type Accent = { bed: number; decay: number; stepDb: number; late?: number };

    /** A 440 Hz tone accented on every beat, stepping `late` seconds after beat 4. */
    function accented({ bed, decay, stepDb, late = 0 }: Accent): Float32Array {
        return Float32Array.from({ length: secondsToSample(8 * BEAT_SECONDS) }, (_, index) => {
            const seconds = index / SAMPLE_RATE;
            const envelope = bed + 0.8 * Math.exp(-(seconds % BEAT_SECONDS) / decay);
            const gain = seconds < AT_SECONDS + late ? 1 : 10 ** (stepDb / 20);
            return 0.3 * Math.sin(2 * Math.PI * 440 * seconds) * envelope * gain;
        });
    }

    const step = { ...STEP, metric: 'levelDb', atBeat: 4, windowBeats: 2, expected: 6, tolerance: 1 };
    const deep = { bed: 0.1, decay: 0.08 };

    it('does not pass an 8.5 dB step that reads as 6', () => {
        const result = judge([accented({ ...deep, stepDb: 8.5 })], { ...step, maxOffsetMs: 100 });

        expect(result.status).toBe('fail');
        expect(result.message).toMatch(/failed: inner-half change \(\+7\.\d\d dB\), too unsteady to place a step/u);
    });

    it('refuses a true step on that rhythm, naming change as the way to check it', () => {
        const result = judge([accented({ ...deep, stepDb: 6 })], { ...step, maxOffsetMs: 100 });

        expect(result.status).toBe('fail');
        expect(result.message).toMatch(/too unsteady to place a step \(varies by .+ dB.+\): use change/u);
    });

    it('does not pass a step 40 ms past its limit on a shallow accent', () => {
        const signal = accented({ bed: 0.5, decay: 0.03, stepDb: 6, late: 0.07 });

        const result = judge([signal], { ...step, maxOffsetMs: 30 });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('failed: too unsteady to place a step');
    });

    it('is measured by change over whole repeats, which tells 6 dB from 8.5', () => {
        const signal = accented({ ...deep, stepDb: 6 });
        const change = { ...CHANGE, metric: 'levelDb', before: [2, 4], after: [4, 6], tolerance: 0.1 };

        const right = judge([signal], { ...change, expected: 6 });
        const wrong = judge([signal], { ...change, expected: 8.5 });

        expect(right.status).toBe('pass');
        expect(wrong.status).toBe('fail');
    });

    // An 8 Hz sine of `depth` dB varies by about 0.71 of it; 0.15 of a 6.02 dB step is 0.9 dB.
    const trembling = (depth: number) =>
        shaped(tone(), (seconds) => 10 ** ((depth * Math.sin(2 * Math.PI * 8 * seconds)) / 20) * stepGain(2)(seconds));
    const tremolo = { ...STEP, metric: 'levelDb', expected: 6.02, tolerance: 1, maxOffsetMs: 100 };

    it('passes a step on a tremolo just inside the limit', () => {
        const result = judge([trembling(1.1)], tremolo);

        expect(result.status).toBe('pass');
    });

    it('refuses a step on a tremolo just outside the limit, on that alone', () => {
        const result = judge([trembling(1.5)], tremolo);

        expect(result.status).toBe('fail');
        expect(result.message).toMatch(/failed: too unsteady to place a step [^,]+, limit 0\.90 dB\): use change$/u);
    });

    const steadySources = [
        ['a 440 Hz sine', tone],
        ['wideband noise', hiss],
    ] as const;
    const regions = [
        ['the shortest region', { windowBeats: 0.15, maxOffsetMs: 20 }],
        ['four beats', { windowBeats: 1.4, maxOffsetMs: 30 }],
    ] as const;
    const steadySteps = steadySources.flatMap(([source, make]) =>
        regions.map(([region, limits]) => ({ source, make, region, limits }))
    );

    it.each(steadySteps)('passes a true 6 dB step on $source in $region', ({ make, limits }) => {
        const signal = shaped(make(), stepGain(2));

        const result = judge([signal], { ...STEP, metric: 'levelDb', expected: 6.02, tolerance: 1, ...limits });

        expect(result.status).toBe('pass');
    });
});

describe('beat windows on a capture', () => {
    const setLoop = { kind: 'setLoop', startBar: 3, endBar: 7 };
    const loopExport = { kind: 'capture', id: 'mix', capture: { kind: 'export', range: 'loop' } };
    // The loop starts at beat 8, so beats 10.8 and 13.6 are 2 s and 4 s after it.
    const inLoop = {
        ...CHANGE,
        metric: 'levelDb',
        before: [8, 10.8],
        after: [10.8, 13.6],
        expected: 6.02,
        tolerance: 0.05,
    };

    it.each([
        ['', [setLoop, loopExport]],
        [' after loopOff', [setLoop, { kind: 'loopOff' }, loopExport]],
    ])('counts a loop export%s from the loop start', (_name, steps) => {
        const result = judge([shaped(tone(), stepGain(2))], inLoop, steps);

        expect(result.status).toBe('pass');
    });

    it('lists the events inside a beat window without judging them', () => {
        const signal = noise(4, 0.02, 3);
        signal[secondsToSample(0.5)] = 0.9;
        signal[secondsToSample(2.5)] = 0.9;
        signal[secondsToSample(3.5)] = 0.9;

        const result = judge([signal], {
            kind: 'report',
            id: 'window-hits',
            capture: 'mix',
            event: 'discontinuities',
            withinBeats: { from: 2.8, to: 4.2 },
        });

        expect(result.status).toBe('informational');
        expect(result.message).toContain('1 discontinuity(ies)');
        expect(result.message).toContain('2.500 s');
        expect(result.message).not.toContain('0.500 s (');
        expect(result.message).not.toContain('3.500 s (');
        expect(result.timestamps).toHaveLength(1);
    });
});

describe('one hit on the predicted beat', () => {
    // A quiet bed with one slowly decaying hit on beat 2.8: the sides differ, but the level does not stay.
    const hit = () =>
        shaped(sine(4, 440, 0.05), (seconds) => (seconds < 2 ? 1 : 1 + 9 * Math.exp(-(seconds - 2) / 0.5)));

    it('does not pass as a step, naming the outer halves and their change', () => {
        const result = judge([hit()], {
            ...STEP,
            metric: 'levelDb',
            expected: 14.25,
            tolerance: 1,
            maxOffsetMs: 30,
        });

        expect(result.status).toBe('fail');
        expect(result.message).toMatch(/failed: outer-half change \(\+9\.\d\d dB\)/u);
    });

    const halving = { ...STEP, metric: 'levelDb', expected: -6.02, tolerance: 1, maxOffsetMs: 30 };
    /** The tone at half level from beat 2.8 for `length` seconds, and back at full level after it. */
    const dipped = (length: number) => shaped(tone(), (seconds) => (seconds >= 2 && seconds < 2 + length ? 0.5 : 1));

    it('passes a lasting drop to half level as a step down', () => {
        const result = judge([dipped(2)], halving);

        expect(result.status).toBe('pass');
    });

    it('does not pass a 200 ms dip that recovers as a step down', () => {
        const result = judge([dipped(0.2)], halving);

        expect(result.status).toBe('fail');
    });

    // The dip fills enough of the after side to pass as its change; only the second half of that side shows it.
    it('does not pass a 930 ms dip that recovers, on its outer halves and its unsteadiness', () => {
        const result = judge([dipped(0.93)], halving);

        expect(result.status).toBe('fail');
        expect(result.message).toMatch(/failed: outer-half change \(-4\.\d\d dB\), too unsteady [^;]*: use change$/u);
    });

    it('cannot judge a step whose outer halves are shorter than one analysis frame', () => {
        const result = judge([shaped(tone(), stepGain(2))], {
            ...STEP,
            metric: 'levelDb',
            windowBeats: 0.14,
            expected: 6.02,
            tolerance: 0.5,
            maxOffsetMs: 30,
        });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('outer half');
        expect(result.message).toContain('2048-sample analysis frame');
    });

    it('names both changes of a step in the wrong direction at the predicted beat', () => {
        const signal = shaped(tone(), (seconds) => (seconds < 2 ? 2 : 1));

        const result = judge([signal], {
            ...STEP,
            metric: 'levelDb',
            expected: 6.02,
            tolerance: 0.3,
            maxOffsetMs: 30,
        });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('failed: change (-6.02 dB), outer-half change (-6.02 dB)');
        expect(result.message).not.toMatch(/failed: .*(offset|ramp)/u);
    });

    it('leaves the guard zone out of both sides', () => {
        const signal = shaped(tone(), stepGain(2));
        for (let index = secondsToSample(1.975); index < secondsToSample(2.025); index++) {
            signal[index] = 0.9 * Math.sin((2 * Math.PI * 440 * index) / SAMPLE_RATE);
        }

        const result = judge([signal], {
            ...STEP,
            metric: 'levelDb',
            expected: 6.02,
            tolerance: 0.3,
            maxOffsetMs: 30,
        });

        expect(result.message).toContain('levelDb change +6.02 dB');
    });
});

describe('a constant offset is not sound', () => {
    it.each(['levelDb', 'centroidOctaves'])('reads a window of pure DC as silent for %s', (metric) => {
        const signal = Float32Array.from(tone(), (value, index) => 0.2 + (index < secondsToSample(2) ? 0 : value));

        const result = judge([signal], { ...CHANGE, metric, expected: 0, tolerance: 1000 });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('below -100 dBFS');
    });

    it('passes a real step carrying a constant DC offset', () => {
        const signal = Float32Array.from(shaped(tone(), stepGain(2)), (value) => value + 0.1);

        const result = judge([signal], {
            ...STEP,
            metric: 'levelDb',
            expected: 6.02,
            tolerance: 0.3,
            maxOffsetMs: 30,
        });

        expect(result.status).toBe('pass');
    });

    it('places a quiet step on an offset far louder than it', () => {
        // 2.5 cycles fill a level frame, so with the offset counted each frame swings by more than the step.
        const quiet = shaped(sine(4, 125, 0.01), stepGain(2));
        const signal = Float32Array.from(quiet, (value) => value + 0.2);

        const result = judge([signal], {
            ...STEP,
            metric: 'levelDb',
            expected: 6.02,
            tolerance: 0.3,
            maxOffsetMs: 30,
        });

        expect(result.status).toBe('pass');
    });

    it('does not read an offset that starts between the windows as a centroid change', () => {
        const signal = Float32Array.from(tone(), (value, index) => value + (index < secondsToSample(2) ? 0 : 0.2));

        const result = judge([signal], { ...CHANGE, metric: 'centroidOctaves', expected: 0, tolerance: 0.01 });

        expect(result.status).toBe('pass');
    });

    it('keeps a window finite when a NaN lies outside it', () => {
        const signal = shaped(tone(), stepGain(2));
        signal[secondsToSample(0.5)] = Number.NaN;
        const change = { ...CHANGE, metric: 'levelDb', before: [1.4, 2.8], expected: 6.02, tolerance: 0.05 };

        const result = judge([signal], change);

        expect(result.status).toBe('pass');
    });

    it('leaves the samples of its caller untouched', () => {
        const signal = Float32Array.from(shaped(tone(), stepGain(2)), (value) => value + 0.1);
        const original = signal.slice();
        const { scenario } = writeInputs([signal], [{ ...CHANGE, metric: 'levelDb', expected: 6, tolerance: 1 }]);
        const parsed = parseScenario(JSON.parse(readFileSync(scenario, 'utf8')));
        if (!parsed.ok) {
            throw new Error(parsed.errors.join('\n'));
        }

        measureAutomation(
            { channels: [signal], length: signal.length, sampleRate: SAMPLE_RATE },
            parsed.scenario,
            'mix'
        );

        expect(signal).toEqual(original);
    });
});

describe('the silence floor', () => {
    const quietThenTone = (amplitude: number) => shaped(tone(), (seconds) => (seconds < 2 ? amplitude / 0.25 : 1));

    it('reads a window below -100 dBFS as silent', () => {
        const result = judge([quietThenTone(1e-6)], { ...CHANGE, metric: 'levelDb', expected: 0, tolerance: 1000 });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('below -100 dBFS');
    });

    it('still measures a window at -83 dBFS', () => {
        const result = judge([quietThenTone(1e-4)], {
            ...CHANGE,
            metric: 'levelDb',
            expected: 67.96,
            tolerance: 0.1,
        });

        expect(result.status).toBe('pass');
    });
});

describe('channels and weighting', () => {
    it.each([
        ['levelDb', () => shaped(tone(), stepGain(2)), 6.02],
        ['centroidOctaves', () => lowpassed(hiss(), cutoffStep(2)), 0.7],
    ])('measures %s content that lives only in the second channel', (metric, make, expected) => {
        const right = make();

        const result = judge([new Float32Array(right.length), right], {
            ...CHANGE,
            metric,
            expected,
            tolerance: 0.15,
        });

        expect(result.status).toBe('pass');
    });

    it('fails a window holding a non-finite sample in the second channel only', () => {
        const right = tone();
        right[secondsToSample(1)] = Number.NaN;

        const result = judge([tone(), right], { ...CHANGE, metric: 'levelDb', expected: 0, tolerance: 1000 });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('non-finite');
    });

    it('weights the centroid by power, so a quiet bright second barely moves a loud dark one', () => {
        const signal = sine(4, 200, 0.5);
        const bright = sine(1, 8000, 0.005);
        signal.set(bright, secondsToSample(3));

        const result = judge([signal], { ...CHANGE, metric: 'centroidOctaves', expected: 0, tolerance: 0.1 });

        expect(result.status).toBe('pass');
    });

    it('hears the last samples of a window in its centroid', () => {
        const signal = sine(4, 440, 0.05);
        // The hop grid of the after window stops 768 samples short of its end.
        const tail = secondsToSample(4) - 768;
        for (let index = tail; index < signal.length; index++) {
            signal[index] = 0.9 * Math.sin((2 * Math.PI * 8000 * index) / SAMPLE_RATE);
        }

        const result = judge([signal], { ...CHANGE, metric: 'centroidOctaves', expected: 3.3, tolerance: 1 });

        expect(result.status).toBe('pass');
    });
});

describe('gated material', () => {
    /** 40% of each 125 ms sounding, doubled from beat 2.8. */
    const fortyDuty = (gap: number) =>
        shaped(tone(), (seconds) => (seconds % 0.125 < 0.05 ? 1 : gap) * stepGain(2)(seconds));
    const level = { ...STEP, metric: 'levelDb', expected: 6.02, tolerance: 1, maxOffsetMs: 70 };

    it('refuses a step under a 40% duty gate with 20 dB gaps, which change measures', () => {
        const result = judge([fortyDuty(0.1)], level);
        const change = judge([fortyDuty(0.1)], { ...CHANGE, metric: 'levelDb', expected: 6.02, tolerance: 0.1 });

        expect(result.message).toMatch(ONLY_UNSTEADY);
        expect(change.status).toBe('pass');
    });

    it('names neither a change nor a ramp failure for a 40% duty step with silent gaps', () => {
        const result = judge([fortyDuty(0)], level);

        expect(result.message).toContain('levelDb change +');
        expect(result.message).not.toMatch(/failed: .*(change \(|ramp \()/u);
    });

    it('measures that 40% duty signal with silent gaps as a change', () => {
        const result = judge([fortyDuty(0)], { ...CHANGE, metric: 'levelDb', expected: 6.02, tolerance: 0.1 });

        expect(result.status).toBe('pass');
    });
});

describe('level falling from loud to quiet', () => {
    const level = { ...CHANGE, metric: 'levelDb' };
    /** Full level up to beat 2.8, then `gain`. */
    const dropTo = (gain: number) => (seconds: number) => (seconds < 2 ? 1 : gain);
    const onOffset = (signal: Float32Array, offset: number) => Float32Array.from(signal, (value) => value + offset);
    const low = (frequency: number, gain: number) => shaped(sine(4, frequency, 0.5), dropTo(gain));
    const down = { ...STEP, metric: 'levelDb', expected: -6.02, tolerance: 1, maxOffsetMs: 70 };
    const halving = (seconds: number) => (seconds < 2 ? 2 : 1);

    it.each([40, 60])('refuses a %i Hz tone followed by digital silence as silent', (frequency) => {
        const result = judge([low(frequency, 0)], { ...level, expected: -36, tolerance: 2 });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('the after window is silent');
    });

    const drops = [0, 0.3].flatMap((offset) =>
        [40, 60, 110].flatMap((frequency) => [-40, -60].map((drop) => ({ offset, frequency, drop })))
    );

    it.each(drops)(
        'measures a $drop dB drop on a $frequency Hz tone with offset $offset, and not one 3 dB off',
        ({ offset, frequency, drop }) => {
            const signal = onOffset(low(frequency, 10 ** (drop / 20)), offset);

            const right = judge([signal], { ...level, expected: drop, tolerance: 1 });
            const wrong = judge([signal], { ...level, expected: drop + 3, tolerance: 1 });

            expect(right.message).toContain(`change ${drop}.00 dB`);
            expect(right.status).toBe('pass');
            expect(wrong.status).toBe('fail');
        }
    );

    it.each([0, 0.3])('places a -40 dB step on a 40 Hz tone with offset %d', (offset) => {
        const signal = onOffset(low(40, 0.01), offset);

        const result = judge([signal], { ...down, expected: -40, maxOffsetMs: 30 });

        expect(result.status).toBe('pass');
    });

    it('reads noise below -100 dBFS after a loud 40 Hz tone as silent for the centroid', () => {
        const floor = noise(4, 1e-5, 9);
        const signal = Float32Array.from(sine(4, 40, 0.5), (value, index) =>
            index < secondsToSample(2) ? value : floor[index]!
        );

        const result = judge([signal], { ...CHANGE, metric: 'centroidOctaves', expected: 0, tolerance: 1000 });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('the after window is silent');
    });

    it.each(['levelDb', 'centroidOctaves'])('reads pure DC after a tone as silent for %s', (metric) => {
        const signal = onOffset(shaped(tone(), dropTo(0)), 0.2);

        const result = judge([signal], { ...CHANGE, metric, expected: 0, tolerance: 1000 });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('the after window is silent');
    });

    it('reads a window below -100 dBFS after a tone as silent', () => {
        const result = judge([shaped(tone(), dropTo(4e-6))], { ...level, expected: 0, tolerance: 1000 });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('the after window is silent');
    });

    it('still measures a window at -83 dBFS after a tone', () => {
        const result = judge([shaped(tone(), dropTo(4e-4))], { ...level, expected: -67.96, tolerance: 0.1 });

        expect(result.status).toBe('pass');
    });

    it('fails a downward step 200 ms late on its offset', () => {
        const signal = shaped(tone(), (seconds) => (seconds < 2.2 ? 2 : 1));

        const result = judge([signal], { ...down, tolerance: 2, maxOffsetMs: 30 });

        expect(result.message).toContain('offset +200');
        expect(result.message).toContain('failed: offset');
    });

    it('fails a falling linear ramp as a ramp', () => {
        const signal = shaped(tone(), (seconds) => 3 - rampGain(seconds));

        const result = judge([signal], { ...down, tolerance: 6, maxOffsetMs: 200 });

        expect(result.status).toBe('fail');
        expect(result.message).toContain('failed: ramp');
    });

    it('refuses a downward step under 16th-note gating with 20 dB gaps, which change measures', () => {
        const signal = shaped(tone(), (seconds) => shallowGate(seconds) * halving(seconds));

        const result = judge([signal], down);
        const change = judge([signal], { ...level, expected: -6.02, tolerance: 0.1 });

        expect(result.message).toMatch(ONLY_UNSTEADY);
        expect(change.status).toBe('pass');
    });

    /** 40% of each 125 ms sounding, halved from beat 2.8. */
    const fortyDutyDown = (gap: number) =>
        shaped(tone(), (seconds) => (seconds % 0.125 < 0.05 ? 1 : gap) * halving(seconds));

    it('refuses a downward step under a 40% duty gate with 20 dB gaps, which change measures', () => {
        const result = judge([fortyDutyDown(0.1)], down);
        const change = judge([fortyDutyDown(0.1)], { ...level, expected: -6.02, tolerance: 0.1 });

        expect(result.message).toMatch(ONLY_UNSTEADY);
        expect(change.status).toBe('pass');
    });

    it('names neither a change nor a ramp failure for a downward 40% duty step with silent gaps', () => {
        const result = judge([fortyDutyDown(0)], down);

        expect(result.message).toContain('levelDb change -');
        expect(result.message).not.toMatch(/failed: .*(change \(|ramp \()/u);
    });

    it('measures that downward 40% duty signal with silent gaps as a change', () => {
        const result = judge([fortyDutyDown(0)], { ...level, expected: -6.02, tolerance: 0.1 });

        expect(result.status).toBe('pass');
    });
});

/** A level frame holds about half a cycle of these tones, so its own mean would be mostly signal. */
describe('step on a very low tone', () => {
    const level = { ...STEP, metric: 'levelDb', tolerance: 0.5, maxOffsetMs: 30 };
    type LowStep = { frequency: number; change: number; phase: number; offset?: number };

    function lowTone({ frequency, phase, offset = 0 }: LowStep, decibelsAt: (seconds: number) => number) {
        return Float32Array.from({ length: secondsToSample(4) }, (_, index) => {
            const gain = 10 ** (decibelsAt(index / SAMPLE_RATE) / 20);
            return offset + 0.25 * Math.sin((2 * Math.PI * frequency * index) / SAMPLE_RATE + phase) * gain;
        });
    }

    it.each<LowStep>([
        { frequency: 26.7, change: 3, phase: 0 },
        { frequency: 26.7, change: 3, phase: 1.89 },
        { frequency: 26.7, change: -3, phase: 1.26 },
        { frequency: 26.7, change: 6, phase: 0 },
        { frequency: 26.7, change: -6, phase: 0.63 },
        { frequency: 27.5, change: 3, phase: 0.63 },
        { frequency: 27.5, change: -3, phase: 0.63 },
        { frequency: 27.5, change: 6, phase: 0.63 },
        { frequency: 27.5, change: -6, phase: 2.52 },
        { frequency: 27.5, change: -6, phase: 2.52, offset: 0.3 },
    ])('passes only the on-time step: %o', (signal) => {
        const { onTime, late, ramped } = judgeThree(signal);

        expect(onTime.status).toBe('pass');
        expect(late.status).toBe('fail');
        expect(ramped.status).toBe('fail');
    });

    // At 30 Hz the frames ripple by more than the share of a 3 dB step that the check allows.
    it.each<LowStep>([
        { frequency: 30, change: 3, phase: 0.63 },
        { frequency: 30, change: 3, phase: 2.52 },
        { frequency: 30, change: -3, phase: 0.63 },
        { frequency: 30, change: -3, phase: 1.89 },
        { frequency: 30, change: -3, phase: 2.52 },
    ])('refuses the on-time step as too unsteady: %o', (signal) => {
        const { onTime, late, ramped } = judgeThree(signal);

        expect(onTime.message).toMatch(ONLY_UNSTEADY);
        expect(late.status).toBe('fail');
        expect(ramped.status).toBe('fail');
    });

    function judgeThree(signal: LowStep) {
        const { change } = signal;
        const size = Math.abs(change);
        const stepAt = (at: number) => (seconds: number) => (seconds < at === change > 0 ? -size : 0);
        /** Linear in dB over the middle second of the region, between the same two levels. */
        const ramp = (seconds: number) => {
            const along = Math.min(1, Math.max(0, seconds - 1.5));
            return -size * (change > 0 ? 1 - along : along);
        };

        const onTime = judge([lowTone(signal, stepAt(2))], { ...level, expected: change });
        const late = judge([lowTone(signal, stepAt(2.05))], { ...level, expected: change });
        const ramped = judge([lowTone(signal, ramp)], {
            ...level,
            expected: change,
            tolerance: 1,
            maxOffsetMs: 200,
        });

        return { onTime, late, ramped };
    }
});

describe('a constant offset that moves between the windows', () => {
    it('leaves the level change at 0, as each window is taken about its own mean', () => {
        // Five seconds, so a mean over the whole capture would lie nearer one window's offset than the other's.
        const signal = Float32Array.from(
            sine(5, 440, 0.25),
            (value, index) => value + (index < secondsToSample(2) ? 0 : 0.3)
        );

        const result = judge([signal], {
            ...CHANGE,
            metric: 'levelDb',
            before: [0, 2.1],
            after: [3.5, 5.6],
            expected: 0,
            tolerance: 0.01,
        });

        expect(result.status).toBe('pass');
    });
});

describe('a step window starting a rounding error before its loop', () => {
    it('is measured from sample 0', () => {
        const steps = [
            { kind: 'setLoop', startBar: 2, endBar: 3 },
            { kind: 'capture', id: 'mix', capture: { kind: 'export', range: 'loop' } },
        ];
        // At 132 BPM the step, 0.35 beats after the loop start, is 159 ms into the capture.
        const signal = shaped(tone(), stepGain((0.35 * 60) / 132));
        const step = { ...STEP, atBeat: 4.35, windowBeats: 0.35 };

        const result = judge(
            [signal],
            { ...step, metric: 'levelDb', expected: 6.02, tolerance: 0.5, maxOffsetMs: 20 },
            steps,
            'demo-concrete-pulse'
        );

        expect(result.message).not.toContain('outside the captured audio');
        expect(result.status).toBe('pass');
    });
});

describe('beat report over a truncated event list', () => {
    const expectation = {
        kind: 'report',
        id: 'hits',
        capture: 'mix',
        event: 'clicks',
        withinBeats: { from: 1.4, to: 2.8 },
    } as const;

    /** One listed click, at 0.25 s, out of `count` found; the window is 1 s to 2 s. */
    function describeWith(count: number) {
        const report = analyzeSignal({
            channels: [sine(3, 440, 0.2)],
            length: 3 * SAMPLE_RATE,
            sampleRate: SAMPLE_RATE,
            inputPath: 'capture.wav',
            inputSha256: '0'.repeat(64),
            title: null,
        });
        const clicks = { count, events: [{ timeSeconds: 0.25, channel: 0, magnitudeDb: -6, ratioDb: 30 }] };
        return describeBeatReport(expectation, { ...report, clicks }, { ok: true, from: 1, to: 2 }).message;
    }

    it('does not call an empty window proven when the list is truncated', () => {
        const message = describeWith(2);

        expect(message).toContain('no listed events fall');
        expect(message).toContain('absence is unproven because the event list is truncated');
        expect(message).not.toContain('live');
    });

    it('reports no events in the window when the whole list is there', () => {
        const message = describeWith(1);

        expect(message).toContain('no click(s) within');
        expect(message).not.toContain('truncated');
    });
});

describe('step on rhythmic material', () => {
    const BEAT_SECONDS = 60 / 84;
    const AT_SECONDS = 4 * BEAT_SECONDS;
    /** A 60 Hz kick on every beat over a steady 330 Hz tone, for ten beats. */
    const groove = () =>
        Float32Array.from(sine(10 * BEAT_SECONDS, 330, 0.08), (tone330, index) => {
            const sinceBeat = (index / SAMPLE_RATE) % BEAT_SECONDS;
            const kick = 0.5 * Math.sin(2 * Math.PI * 60 * sinceBeat) * Math.exp(-sinceBeat / 0.12);
            return kick + tone330;
        });
    const step = {
        ...STEP,
        metric: 'levelDb',
        atBeat: 4,
        windowBeats: 2,
        expected: 6.02,
        tolerance: 1,
        maxOffsetMs: 30,
    };

    it('refuses a step over two repeats a side, which change measures', () => {
        const signal = shaped(groove(), stepGain(AT_SECONDS));
        const windows = { before: [2, 4], after: [4, 6] };

        const result = judge([signal], step);
        const change = judge([signal], { ...CHANGE, ...windows, metric: 'levelDb', expected: 6.02, tolerance: 0.1 });

        expect(result.message).toMatch(ONLY_UNSTEADY);
        expect(change.status).toBe('pass');
    });

    // The kick after a downward step is louder than the tail before it, so the best split lands past it.
    it('places the same step downward late, and fails on its offset and its unsteadiness', () => {
        const signal = shaped(groove(), (seconds) => (seconds < AT_SECONDS ? 2 : 1));

        const result = judge([signal], { ...step, expected: -6.02 });

        expect(result.message).toContain('offset +171 ms');
        expect(result.message).toMatch(/failed: offset, too unsteady [^;]*: use change$/u);
    });

    it('fails the same rhythm without the step', () => {
        const result = judge([groove()], step);

        expect(result.status).toBe('fail');
    });

    it('refuses a side that does not split into whole repeats on its outer halves too', () => {
        const result = judge([shaped(groove(), stepGain(AT_SECONDS))], { ...step, windowBeats: 3 });

        expect(result.status).toBe('fail');
        expect(result.message).toMatch(
            /failed: outer-half change \([^)]*\), inner-half change \([^)]*\), too unsteady [^;]*: use change$/u
        );
    });
});

describe('listen command with automation expectations', () => {
    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    function run(expected: number): number {
        const { scenario, input, out } = writeInputs(
            [shaped(tone(), stepGain(2))],
            [
                { ...CHANGE, metric: 'levelDb', expected, tolerance: 0.1 },
                { ...STEP, metric: 'levelDb', expected: 6.02, tolerance: 0.3, maxOffsetMs: 30 },
            ]
        );
        return runListen([input, '--out', out, '--scenario', scenario, '--capture', 'mix']);
    }

    it('exits 0 when the automation is heard and 1 when it is not', () => {
        expect(run(6.02)).toBe(0);
        expect(run(0)).toBe(1);
    });
});

/**
 * The fixture for zipper noise: a 97 Hz sine at amplitude 0.5 under a 250 ms gain ramp from 0 to 1,
 * smooth or held for a number of samples. 97 Hz divides evenly into neither a render quantum nor the
 * automation tick, so the held steps cannot all land on zero crossings.
 */
describe('zipper noise against the click detector', () => {
    const PHASES = Array.from({ length: 8 }, (_, index) => (index * Math.PI) / 8);

    function zipper(holdSamples: number, phase: number): Float32Array {
        const length = secondsToSample(0.25);
        return Float32Array.from({ length }, (_, index) => {
            const held = holdSamples === 0 ? index : index - (index % holdSamples);
            return 0.5 * (held / length) * Math.sin((2 * Math.PI * 97 * index) / SAMPLE_RATE + phase);
        });
    }

    function clickCounts(holdSamples: number): number[] {
        return PHASES.map((phase) => {
            const signal = zipper(holdSamples, phase);
            return measureClicks([signal], signal.length, SAMPLE_RATE).count;
        });
    }

    it('hears nothing in the clean ramp at any phase, with the second difference 20 dB under the floor', () => {
        expect(clickCounts(0)).toEqual(PHASES.map(() => 0));
        for (const phase of PHASES) {
            const signal = zipper(0, phase);
            let largest = 0;
            for (let index = 2; index < signal.length; index++) {
                const second = Math.abs(signal[index]! - 2 * signal[index - 1]! + signal[index - 2]!);
                largest = Math.max(largest, second);
            }
            // Click detection needs a second difference of at least 1e-3.
            expect(20 * Math.log10(1e-3 / largest)).toBeGreaterThan(20);
        }
    });

    it.each([
        ['one 128-sample render quantum', 128],
        ['the 10 ms automation tick', 480],
        ['a 20 ms hold', 960],
    ])('hears %s at every phase', (_name, holdSamples) => {
        expect(Math.min(...clickCounts(holdSamples))).toBeGreaterThan(0);
    });

    // Limits: it misses holds up to 48 samples, holds of 55 to 59, and one of 495 samples (a carrier period).
    it.each([59, 495])('misses a %i-sample hold at some phase', (holdSamples) => {
        expect(Math.min(...clickCounts(holdSamples))).toBe(0);
    });

    it('cannot replace the click detector with the discontinuity detector for a render quantum', () => {
        const counts = PHASES.map((phase) => {
            const signal = zipper(128, phase);
            return measureDiscontinuities([signal], signal.length, SAMPLE_RATE).count;
        });

        expect(counts).toEqual(PHASES.map(() => 0));
    });
});
