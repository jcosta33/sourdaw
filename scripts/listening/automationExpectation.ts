/** Verdicts for `change` and `step` expectations from the measurements the caller made. */

import type { AutomationResult } from './automationMetrics';
import type { AutomationMetric, ScenarioExpectation } from './scenarioTypes';

type ChangeExpectation = Extract<ScenarioExpectation, { kind: 'change' }>;
type StepExpectation = Extract<ScenarioExpectation, { kind: 'step' }>;

export type AutomationCheck = { passed: boolean; message: string; timestamps: number[] };

const CHANGE_UNITS: Record<AutomationMetric, string> = { levelDb: 'dB', centroidOctaves: 'octaves' };

/**
 * The largest of the shares swept (0.1, 0.15, 0.2) at which no swept late, wrong-sized or ramped case passed.
 * On steady signals, linear ramps up to about a third of the region still pass as steps.
 */
const MAX_SPREAD_SHARE = 0.15;

function signed(value: number, digits: number): string {
    return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`;
}

function describeChange(change: number, expectation: ChangeExpectation | StepExpectation): string {
    const unit = CHANGE_UNITS[expectation.metric];
    return `${expectation.metric} change ${signed(change, 2)} ${unit}, expected ${expectation.expected} +/- ${expectation.tolerance} ${unit}`;
}

function within(change: number, expectation: ChangeExpectation | StepExpectation): boolean {
    return Math.abs(change - expectation.expected) <= expectation.tolerance;
}

function unavailable(id: string, result: AutomationResult | undefined): AutomationCheck {
    const reason = result?.kind === 'unavailable' ? result.reason : 'the automation measurement was not run';
    return { passed: false, message: `${id}: ${reason}`, timestamps: [] };
}

export function checkChange(expectation: ChangeExpectation, result: AutomationResult | undefined): AutomationCheck {
    if (result?.kind !== 'change') {
        return unavailable(expectation.id, result);
    }
    const unit = expectation.metric === 'levelDb' ? 'dBFS' : 'Hz';
    const windows = `before ${result.before.toFixed(2)} ${unit}, after ${result.after.toFixed(2)} ${unit}`;
    return {
        passed: within(result.change, expectation),
        message: `${expectation.id}: ${describeChange(result.change, expectation)} (${windows})`,
        timestamps: [result.afterSeconds],
    };
}

export function checkStep(expectation: StepExpectation, result: AutomationResult | undefined): AutomationCheck {
    if (result?.kind !== 'step') {
        return unavailable(expectation.id, result);
    }
    const offsetMs = (result.splitSeconds - result.predictedSeconds) * 1000;
    const failed: string[] = [];
    if (!(Math.abs(offsetMs) <= expectation.maxOffsetMs)) {
        failed.push('offset');
    }
    const unit = CHANGE_UNITS[expectation.metric];
    if (!within(result.change, expectation)) {
        failed.push(`change (${signed(result.change, 2)} ${unit})`);
    }
    // One decaying hit moves the whole after side but not its second half. Drift beside a smaller jump
    // carries the sides apart, but the halves next to the event stay closer than the step.
    const halves = [
        { pair: 'outer', change: result.outerChange },
        { pair: 'inner', change: result.innerChange },
    ];
    for (const { pair, change } of halves) {
        if (!within(change, expectation)) {
            failed.push(`${pair}-half change (${signed(change, 2)} ${unit})`);
        }
    }
    // Material that varies about as much as the step leaves the split, and so the timing, to chance.
    const limit = MAX_SPREAD_SHARE * Math.abs(expectation.expected);
    if (!(result.spread <= limit)) {
        const varies = `varies by ${result.spread.toPrecision(2)} ${unit} around the two levels`;
        const bound = `limit ${limit.toPrecision(2)} ${unit}`;
        failed.push(`too unsteady to place a step (${varies}, ${bound}): use change`);
    }
    // A steady ramp also splits best in the middle; only a step is fitted better by two levels than by a line.
    if (!(result.stepError < result.lineError)) {
        failed.push('ramp (a straight line fits at least as well as a step)');
    }
    const timing = `split at ${result.splitSeconds.toFixed(3)} s (predicted ${result.predictedSeconds.toFixed(3)} s, offset ${signed(offsetMs, 0)} ms, limit ${expectation.maxOffsetMs} ms)`;
    const fits = `squared error: two levels ${result.stepError.toPrecision(3)}, straight line ${result.lineError.toPrecision(3)}`;
    const verdict = failed.length === 0 ? '' : `; failed: ${failed.join(', ')}`;
    const changes = `${describeChange(result.change, expectation)}, outer halves ${signed(result.outerChange, 2)} ${unit}, inner halves ${signed(result.innerChange, 2)} ${unit}`;
    return {
        passed: failed.length === 0,
        message: `${expectation.id}: ${timing}; ${changes}; ${fits}${verdict}`,
        timestamps: [result.splitSeconds],
    };
}
