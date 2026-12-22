/**
 * Maps project beats onto capture seconds for expectations timed in beats. Only an export capture can
 * be placed: a live capture's start is not exact (a seek may land up to half a beat off, the latency
 * after Play is not measured, and demo loops start enabled).
 */

import { barToBeat } from './runner/rulerCalibration';
import { fail, type Errors } from './scenarioFields';

import type { BeatRange, ScenarioExpectation, ScenarioStep } from './scenarioTypes';

/** The tempo of a fixture, and the last beat up to which it and 4/4 hold if they do not hold throughout. */
type FixtureTempo = { bpm: number; lastConstantBeat?: number };

/** Nebula Drift changes meter and starts a tempo ramp at beat 148 (createNebulaDriftDemo.ts). */
const FIXTURE_TEMPOS: ReadonlyMap<string, FixtureTempo> = new Map([
    ['demo-amber-crumb', { bpm: 84 }],
    ['demo-concrete-pulse', { bpm: 132 }],
    ['demo-glass-canopy', { bpm: 74 }],
    ['demo-nebula-drift', { bpm: 76, lastConstantBeat: 148 }],
]);

export type CaptureTimeline = {
    /** Project beat at capture time zero; null if the steps do not fix it. */
    startBeat: number | null;
    /** Where the capture's loop ends: an export tail follows it. */
    loopEndBeat: number | null;
};

type Loop = { startBeat: number; endBeat: number };

/** A loop export renders the last loop region set, whether or not looping is still on. */
function exportTimeline(range: 'song' | 'loop', loop: Loop | null): CaptureTimeline {
    if (range === 'song') {
        return { startBeat: 0, loopEndBeat: null };
    }
    return { startBeat: loop?.startBeat ?? null, loopEndBeat: loop?.endBeat ?? null };
}

/** The timeline of an export capture; undefined for a live or undeclared one. */
export function captureTimeline(steps: readonly ScenarioStep[], captureId: string): CaptureTimeline | undefined {
    let loop: Loop | null = null;
    for (const step of steps) {
        if (step.kind === 'setLoop') {
            loop = { startBeat: barToBeat(step.startBar), endBeat: barToBeat(step.endBar) };
        }
        if (step.kind === 'capture' && step.id === captureId) {
            return step.capture.kind === 'export' ? exportTimeline(step.capture.range, loop) : undefined;
        }
    }
    return undefined;
}

export type SecondsWindow = { ok: true; from: number; to: number } | { ok: false; reason: string };

function unknownTempo(template: string): string {
    const known = [...FIXTURE_TEMPOS.keys()].join(', ');
    return `no tempo is recorded for fixture ${template}, so beats cannot be placed (recorded: ${known})`;
}

/** A beat range in the seconds of an export capture. */
export function beatRangeSeconds(
    range: BeatRange,
    template: string,
    timeline: CaptureTimeline | undefined
): SecondsWindow {
    const tempo = FIXTURE_TEMPOS.get(template);
    if (tempo === undefined) {
        return { ok: false, reason: unknownTempo(template) };
    }
    if (timeline === undefined || timeline.startBeat === null) {
        return { ok: false, reason: 'the start beat of the capture is unknown, so the beat window cannot be placed' };
    }
    const { startBeat } = timeline;
    const seconds = (beat: number) => ((beat - startBeat) * 60) / tempo.bpm;
    return { ok: true, from: seconds(range[0]), to: seconds(range[1]) };
}

/** The whole beat range an expectation looks at, if it is timed in beats. */
function beatRangeOf(expectation: ScenarioExpectation): BeatRange | undefined {
    if (expectation.kind === 'change') {
        return [expectation.before[0], expectation.after[1]];
    }
    if (expectation.kind === 'step') {
        return [expectation.atBeat - expectation.windowBeats, expectation.atBeat + expectation.windowBeats];
    }
    if (expectation.kind === 'report' && expectation.withinBeats !== undefined) {
        return [expectation.withinBeats.from, expectation.withinBeats.to];
    }
    return undefined;
}

/** The bar a step names that reaches furthest along the timeline, with the key that names it. */
function furthestBar(step: ScenarioStep): { key: string; bar: number } | undefined {
    if (step.kind === 'setLoop') {
        return { key: 'endBar', bar: step.endBar };
    }
    if (step.kind === 'seek') {
        return { key: 'bar', bar: step.bar };
    }
    if (step.kind === 'capture' && step.capture.kind === 'loopback' && step.capture.fromBar !== undefined) {
        return { key: 'capture/fromBar', bar: step.capture.fromBar };
    }
    return undefined;
}

function checkStepBars(template: string, lastBeat: number, steps: readonly ScenarioStep[], errors: Errors): void {
    for (const [index, step] of steps.entries()) {
        const named = furthestBar(step);
        if (named !== undefined && barToBeat(named.bar) > lastBeat) {
            fail(
                errors,
                `/steps/${index}/${named.key}`,
                `bar ${named.bar} is past beat ${lastBeat}, where ${template} stops being constant 4/4`
            );
        }
    }
}

function windowProblem(
    range: BeatRange,
    capture: string,
    timeline: CaptureTimeline,
    lastBeat: number | undefined
): string | undefined {
    const { startBeat, loopEndBeat } = timeline;
    if (startBeat === null) {
        return `the project beat at the start of capture ${JSON.stringify(capture)} cannot be derived from the steps (a loop export needs an earlier setLoop)`;
    }
    if (range[0] < startBeat) {
        return `the beat window starts before capture ${JSON.stringify(capture)} does (beat ${startBeat})`;
    }
    if (loopEndBeat !== null && range[1] > loopEndBeat) {
        return `the beat window ends after the loop end (beat ${loopEndBeat})`;
    }
    if (lastBeat !== undefined && range[1] > lastBeat) {
        return `the beat window ends after beat ${lastBeat}, where the fixture stops being constant 4/4`;
    }
    return undefined;
}

function liveProblem(expectation: ScenarioExpectation): string {
    const reason =
        "needs an export capture: a live capture's start is not exact (a seek may land up to half a beat off, the latency after Play is not measured, and demo loops start enabled)";
    return expectation.kind === 'report' ? `${reason}; use aroundSeam for a live capture` : reason;
}

function isLive(steps: readonly ScenarioStep[], captureId: string): boolean {
    return steps.some((step) => step.kind === 'capture' && step.id === captureId && step.capture.kind === 'loopback');
}

/** A step's offset limit has to fit inside each side of the step, which takes the tempo to know. */
function checkStepOffset(expectation: ScenarioExpectation, bpm: number, path: string, errors: Errors): void {
    if (expectation.kind !== 'step') {
        return;
    }
    const sideMs = (expectation.windowBeats * 60_000) / bpm;
    if (expectation.maxOffsetMs >= sideMs) {
        fail(errors, `${path}/maxOffsetMs`, `must be shorter than windowBeats (${sideMs} ms)`);
    }
}

export function checkBeatWindows(
    template: string,
    steps: readonly ScenarioStep[],
    expectations: readonly ScenarioExpectation[],
    errors: Errors
): void {
    const tempo = FIXTURE_TEMPOS.get(template);
    const lastBeat = tempo?.lastConstantBeat;
    if (lastBeat !== undefined) {
        checkStepBars(template, lastBeat, steps, errors);
    }
    for (const [index, expectation] of expectations.entries()) {
        const range = beatRangeOf(expectation);
        if (range === undefined) {
            continue;
        }
        const path = `/expectations/${index}`;
        if (isLive(steps, expectation.capture)) {
            fail(errors, path, liveProblem(expectation));
            continue;
        }
        if (tempo === undefined) {
            fail(errors, path, unknownTempo(template));
            continue;
        }
        checkStepOffset(expectation, tempo.bpm, path, errors);
        const timeline = captureTimeline(steps, expectation.capture);
        if (timeline === undefined) {
            continue;
        }
        const problem = windowProblem(range, expectation.capture, timeline, lastBeat);
        if (problem !== undefined) {
            fail(errors, path, problem);
        }
    }
}
