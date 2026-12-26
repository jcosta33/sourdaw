import { type DrumEngineType, type StepCondition, type ToasterKit } from '../../models/ToasterKit';

import { getStepEngineName } from './stepEngineNames';

export type StepChoice<Value> = { value: Value; label: string };

/** A retrigger count is the hits added to the first one. */
export const REPEAT_CHOICES: readonly StepChoice<number>[] = [
    { value: 0, label: 'None' },
    { value: 1, label: '2×' },
    { value: 2, label: '3×' },
    { value: 3, label: '4×' },
    { value: 7, label: '8×' },
];

export const PLAYS_CHOICES: readonly StepChoice<StepCondition>[] = [
    { value: 'always', label: 'Always' },
    { value: 'fill', label: 'Fill' },
    { value: 'not-fill', label: 'Not fill' },
    { value: 'first', label: 'First' },
    { value: 'not-first', label: 'Not first' },
];

export const CHANCE_CHOICES: readonly StepChoice<number>[] = [
    { value: 1, label: '100%' },
    { value: 0.75, label: '75%' },
    { value: 0.5, label: '50%' },
    { value: 0.25, label: '25%' },
    { value: 0.1, label: '10%' },
];

export const TIMING_CHOICES: readonly StepChoice<number>[] = [
    { value: -0.25, label: '-25%' },
    { value: -0.1, label: '-10%' },
    { value: 0, label: 'On beat' },
    { value: 0.1, label: '+10%' },
    { value: 0.25, label: '+25%' },
];

// Float arithmetic can leave a saved value a hair off the one it stands for, such as -0.10000000000000002.
const VALUE_TOLERANCE = 1e-6;
const MOST_PERCENT_DECIMALS = 4;

/** Whether a saved value is the one a choice stands for. */
export function isSameStepValue<Value>(saved: Value, choice: Value): boolean {
    if (typeof saved === 'number' && typeof choice === 'number') {
        return Math.abs(saved - choice) < VALUE_TOLERANCE;
    }
    return saved === choice;
}

/** Whether a step with this chance plays only some of the time. */
export function isBelowFullChance(probability: number): boolean {
    return probability < 1 && !isSameStepValue(probability, 1);
}

export function isOffBeat(microTiming: number): boolean {
    return !isSameStepValue(microTiming, 0);
}

export function describeRepeat(retriggerCount: number): string {
    return `${retriggerCount + 1}×`;
}

/** A value no choice stands for, in percent, with the decimals it takes not to read as one of them. */
function readPercent(fraction: number, choices: readonly StepChoice<number>[]): number {
    const readsAsChoice = (percent: number) => choices.some((choice) => Math.round(choice.value * 100) === percent);

    let shown = Math.round(fraction * 100);
    for (let decimals = 1; decimals <= MOST_PERCENT_DECIMALS && readsAsChoice(shown); decimals++) {
        shown = Number((fraction * 100).toFixed(decimals));
    }
    return shown;
}

export function describeChance(probability: number): string {
    return `${readPercent(probability, CHANCE_CHOICES)}%`;
}

export function describeTiming(microTiming: number): string {
    const percent = readPercent(microTiming, TIMING_CHOICES);
    const sign = percent > 0 ? '+' : '';
    return `${sign}${percent}%`;
}

const BASE_ENGINES: readonly DrumEngineType[] = [
    'kick-808',
    'snare-808',
    'clap',
    'hihat-closed',
    'hihat-open',
    'rimshot',
    'cowbell',
    'clave',
    'tom-808-low',
    'kick-909',
    'clap-909',
    'hihat-909',
    'fm-perc',
    'fm-kick',
];

// A kit without named modal voicing plays all four as Tabla, so it is not offered them.
const NAMED_MODAL_ENGINES: readonly DrumEngineType[] = ['modal-tabla', 'modal-bongo', 'modal-woodblock', 'modal-metal'];

/** The sound locks a kit offers, after the choice that locks none. */
export function getSoundChoices(modalVoicing: ToasterKit['modalVoicing']): StepChoice<DrumEngineType | null>[] {
    const engines = modalVoicing === 'named' ? [...BASE_ENGINES, ...NAMED_MODAL_ENGINES] : BASE_ENGINES;
    return [
        { value: null, label: "Pad's own" },
        ...engines.map((engine) => ({ value: engine, label: getStepEngineName(engine) })),
    ];
}
