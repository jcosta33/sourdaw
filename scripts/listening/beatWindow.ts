/**
 * Maps project beats onto capture seconds for expectations timed in beats. The project beat at
 * capture time zero comes from the scenario's steps, and the tempo is constant.
 */

import { barToBeat } from './runner/rulerCalibration';
import { fail, type Errors } from './scenarioFields';

import type { BeatRange, ScenarioExpectation, ScenarioStep } from './scenarioTypes';

/**
 * Fixtures that stop being constant 4/4 at one tempo, with the last beat up to which the mapping
 * holds. Nebula Drift changes meter and starts a tempo ramp at beat 148 (createNebulaDriftDemo.ts).
 */
const CONSTANT_TEMPO_LAST_BEAT: ReadonlyMap<string, number> = new Map([['demo-nebula-drift', 148]]);

export type CaptureTimeline = {
    source: 'export' | 'loopback';
    /** Project beat at capture time zero, or at the Play press for a loopback; null if the steps do not fix it. */
    startBeat: number | null;
    /** Where the capture's loop ends: an export tail or the next live pass follows it. */
    loopEndBeat: number | null;
};

type Loop = { startBeat: number; endBeat: number };
type Transport = { loop: Loop | null; seekBeat: number | null };
type CaptureStep = Extract<ScenarioStep, { kind: 'capture' }>;

function timelineOf(step: CaptureStep, transport: Transport): CaptureTimeline {
    const { capture } = step;
    const { loop, seekBeat } = transport;
    if (capture.kind === 'loopback') {
        const startBeat = capture.fromBar === undefined ? seekBeat : barToBeat(capture.fromBar);
        return { source: 'loopback', startBeat, loopEndBeat: loop?.endBeat ?? null };
    }
    if (capture.range === 'song') {
        return { source: 'export', startBeat: 0, loopEndBeat: null };
    }
    return { source: 'export', startBeat: loop?.startBeat ?? null, loopEndBeat: loop?.endBeat ?? null };
}

/**
 * The transport state after a step. Play, Stop, a live capture and a loop drag (which may click
 * the ruler to calibrate it) all move the playhead, so an earlier seek no longer fixes it.
 */
function afterStep(step: ScenarioStep, transport: Transport): Transport {
    if (step.kind === 'setLoop') {
        const loop = { startBeat: barToBeat(step.startBar), endBeat: barToBeat(step.endBar) };
        return { loop, seekBeat: null };
    }
    if (step.kind === 'loopOff') {
        return { ...transport, loop: null };
    }
    if (step.kind === 'seek') {
        return { ...transport, seekBeat: barToBeat(step.bar) };
    }
    const movesPlayhead =
        step.kind === 'play' || step.kind === 'stop' || (step.kind === 'capture' && step.capture.kind === 'loopback');
    return movesPlayhead ? { ...transport, seekBeat: null } : transport;
}

export function captureTimeline(steps: readonly ScenarioStep[], captureId: string): CaptureTimeline | undefined {
    let transport: Transport = { loop: null, seekBeat: null };
    for (const step of steps) {
        if (step.kind === 'capture' && step.id === captureId) {
            return timelineOf(step, transport);
        }
        transport = afterStep(step, transport);
    }
    return undefined;
}

export type SecondsWindow = { ok: true; from: number; to: number } | { ok: false; reason: string };

/** A beat range in capture seconds: an export starts at its start beat, a loopback reaches it at the Play press. */
export function beatRangeSeconds(
    range: BeatRange,
    bpm: number,
    timeline: CaptureTimeline | undefined,
    playStartSeconds: number | undefined
): SecondsWindow {
    if (timeline === undefined || timeline.startBeat === null) {
        return { ok: false, reason: 'the start beat of the capture is unknown, so the beat window cannot be placed' };
    }
    const origin = timeline.source === 'export' ? 0 : playStartSeconds;
    if (origin === undefined) {
        return { ok: false, reason: 'the Play time of the capture is unknown, so the beat window cannot be placed' };
    }
    const { startBeat } = timeline;
    const seconds = (beat: number) => origin + ((beat - startBeat) * 60) / bpm;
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
        return `the project beat at the start of capture ${JSON.stringify(capture)} cannot be derived from the steps (a loop export needs a loop; a live capture needs fromBar or a seek just before it)`;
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

export function checkBeatWindows(
    template: string,
    steps: readonly ScenarioStep[],
    expectations: readonly ScenarioExpectation[],
    errors: Errors
): void {
    const lastBeat = CONSTANT_TEMPO_LAST_BEAT.get(template);
    if (lastBeat !== undefined) {
        checkStepBars(template, lastBeat, steps, errors);
    }
    for (const [index, expectation] of expectations.entries()) {
        const range = beatRangeOf(expectation);
        const timeline = captureTimeline(steps, expectation.capture);
        if (range === undefined || timeline === undefined) {
            continue;
        }
        const problem = windowProblem(range, expectation.capture, timeline, lastBeat);
        if (problem !== undefined) {
            fail(errors, `/expectations/${index}`, problem);
        }
    }
}
