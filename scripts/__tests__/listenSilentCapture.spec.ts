import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { analyzeSignal, type ListenReport } from '../listening/analyze.ts';
import { checkExpectations, verdictExitCode } from '../listening/checkExpectations.ts';
import { parseScenario, type Scenario } from '../listening/scenario.ts';

import { noise, SAMPLE_RATE, secondsToSample } from './helpers/listenSignals.ts';

const PLAY_START_SECONDS = 0.4;

function pilot(name: string): Scenario {
    const path = join(process.cwd(), 'scripts', 'listening', 'scenarios', `${name}.json`);
    const result = parseScenario(JSON.parse(readFileSync(path, 'utf8')));
    if (!result.ok) {
        throw new Error(result.errors.join('; '));
    }
    return result.scenario;
}

function report(samples: Float32Array): ListenReport {
    return analyzeSignal({
        channels: [samples],
        length: samples.length,
        sampleRate: SAMPLE_RATE,
        inputPath: 'live.wav',
        inputSha256: '0'.repeat(64),
        title: null,
    });
}

/** Program from the Play press until `stopSeconds`, then digital silence to the end of the capture. */
function capture(seconds: number, stopSeconds: number): Float32Array {
    const samples = new Float32Array(secondsToSample(seconds));
    const program = noise(stopSeconds - PLAY_START_SECONDS, 0.2, 7);
    samples.set(
        program.subarray(0, secondsToSample(stopSeconds) - secondsToSample(PLAY_START_SECONDS)),
        secondsToSample(PLAY_START_SECONDS)
    );
    return samples;
}

function liveExit(scenario: Scenario, samples: Float32Array): 0 | 1 {
    return verdictExitCode(
        // As in the pilot runs: live playback was Web Audio, so the live-vs-export null is not applicable.
        checkExpectations(scenario, 'live', report(samples), {
            playStartSeconds: PLAY_START_SECONDS,
            nonNativeEngine: 'Web Audio',
        })
    );
}

describe('live pilots fail a capture without program', () => {
    const pilots = [
        { name: 'amber-crumb-wrap', seconds: 15, seamSeconds: 9 },
        { name: 'amber-crumb-loop-seam', seconds: 40, seamSeconds: 11.8 },
        { name: 'amber-crumb-transport', seconds: 30, seamSeconds: 9 },
    ];

    for (const { name, seconds, seamSeconds } of pilots) {
        it(`${name}: fails an all-silent capture`, () => {
            expect(liveExit(pilot(name), new Float32Array(secondsToSample(seconds)))).toBe(1);
        });

        it(`${name}: fails a capture whose playback stops and stays silent`, () => {
            expect(liveExit(pilot(name), capture(seconds, seamSeconds))).toBe(1);
        });

        it(`${name}: passes the silence and level checks for continuous program`, () => {
            const results = checkExpectations(pilot(name), 'live', report(capture(seconds, seconds)), {
                playStartSeconds: PLAY_START_SECONDS,
            });
            // Noise trips the discontinuity detector, and the null needs a reference; neither is under test here.
            const failed = results.filter(
                (result) => result.status === 'fail' && result.kind !== 'null' && !result.id.includes('discontinuities')
            );

            expect(failed).toEqual([]);
        });
    }
});

describe('scoped absence tests the extent of an event', () => {
    function scenarioWith(event: string): Scenario {
        const result = parseScenario({
            schema: 'sourdaw.listening-scenario/v1',
            id: 'overlap',
            description: 'Scoped absence overlap.',
            fixture: { kind: 'template', template: 'demo-amber-crumb' },
            steps: [{ kind: 'capture', id: 'live', capture: { kind: 'loopback', seconds: 8 } }],
            expectations: [{ kind: 'absent', id: 'scoped', capture: 'live', event, withinSeconds: [3.9, 4.1] }],
        });
        if (!result.ok) {
            throw new Error(result.errors.join('; '));
        }
        return result.scenario;
    }

    it('fails a silence gap that starts before the window and spans it', () => {
        const samples = noise(8, 0.2, 3);
        samples.fill(0, secondsToSample(3.5), secondsToSample(4.5));

        const [result] = checkExpectations(scenarioWith('silenceGaps'), 'live', report(samples));

        expect(result).toMatchObject({ status: 'fail' });
    });

    it('fails a clipping run that starts before the window and reaches into it', () => {
        const samples = noise(8, 0.2, 5);
        samples.fill(1, secondsToSample(3.85), secondsToSample(3.95));

        const [result] = checkExpectations(scenarioWith('clipping'), 'live', report(samples));

        expect(result).toMatchObject({ status: 'fail' });
    });

    it('passes when the gap ends before the window starts', () => {
        const samples = noise(8, 0.2, 3);
        samples.fill(0, secondsToSample(3.0), secondsToSample(3.5));

        const [result] = checkExpectations(scenarioWith('silenceGaps'), 'live', report(samples));

        expect(result).toMatchObject({ status: 'pass' });
    });
});
