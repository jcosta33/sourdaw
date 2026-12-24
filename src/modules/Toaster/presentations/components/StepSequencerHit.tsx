import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { type DrumEngineType, type Step, type StepCondition } from '../../models/ToasterKit';

import { isBelowFullChance } from './stepChoices';

type CellPosition = { padIndex: number; stepIndex: number };

// Two rows of 7px inside the 19px cell, so the marks of one never reach into the other.
const MARK_CLASS_NAME = 'pointer-events-none absolute text-[8px] font-bold leading-[7px]';

function SoundLockMark({ padIndex, stepIndex, soundLock }: CellPosition & { soundLock: DrumEngineType }): ReactElement {
    return (
        <span
            data-testid={`toaster-step-soundlock-${padIndex}-${stepIndex}`}
            className={cn(MARK_CLASS_NAME, 'right-0.5 bottom-0.5 left-0.5 truncate text-center uppercase')}
        >
            {soundLock.replace('modal-', '').replace('-808', '').replace('-909', ' 909')}
        </span>
    );
}

const UNDER_CLASS_NAME = 'right-0.5 bottom-0.5 left-0.5 text-center';

type ConditionMarkProps = CellPosition & {
    condition: StepCondition;
    hasRatchet: boolean;
    hasProbability: boolean;
    narrowSteps: boolean;
    hasSoundLock: boolean;
};

// Beside a repeat mark, or on a narrow step, there is room for two or three letters.
const SHORT_CONDITION_MARKS: Partial<Record<StepCondition, string>> = {
    fill: 'F',
    'not-fill': '!F',
    first: '1',
    'not-first': '!1',
};

// Alone on a step, `not-fill` and `not-first` would both be cut to the same letters.
const LONE_CONDITION_MARKS: Partial<Record<StepCondition, string>> = {
    'not-fill': '!fill',
    'not-first': '!first',
};

function ConditionMark(props: ConditionMarkProps): ReactElement {
    const marks = props.hasRatchet || props.narrowSteps ? SHORT_CONDITION_MARKS : LONE_CONDITION_MARKS;
    const mark = marks[props.condition] ?? props.condition;

    // A repeat mark leaves a narrow step no width beside it, so the condition goes under it, where a lock is named.
    const goesUnder = props.hasRatchet && props.narrowSteps && !props.hasSoundLock;
    // Above, it takes what the ratchet on its left and the probability dot on its right leave.
    const above = cn(
        'top-0.5 right-1 left-0.5 text-right',
        props.hasRatchet && 'left-[15px]',
        props.hasProbability && 'mr-1'
    );

    return (
        <span
            data-testid={`toaster-step-condition-${props.padIndex}-${props.stepIndex}`}
            className={cn(MARK_CLASS_NAME, 'truncate uppercase', goesUnder ? UNDER_CLASS_NAME : above)}
        >
            {mark}
        </span>
    );
}

function ProbabilityMark(): ReactElement {
    return (
        <span
            data-step-probability=""
            className="pointer-events-none absolute top-[3px] right-0.5 size-1 rounded-full bg-current"
        />
    );
}

function RatchetMark({ retriggerCount }: { retriggerCount: number }): ReactElement {
    return <span className={cn(MARK_CLASS_NAME, 'top-0.5 left-0.5 tabular-nums')}>{retriggerCount + 1}×</span>;
}

type StepSequencerHitProps = CellPosition & {
    step: Step;
    /** The pattern has so many steps that each has no room for a word. */
    narrowSteps: boolean;
};

/** The marks on a step that is on. The hit itself is the cell's own fill. */
export const StepSequencerHit = ({ padIndex, stepIndex, step, narrowSteps }: StepSequencerHitProps): ReactElement => {
    const hasRatchet = step.retriggerCount > 0;
    const hasProbability = isBelowFullChance(step.probability);

    return (
        <>
            {step.soundLock ? (
                <SoundLockMark padIndex={padIndex} stepIndex={stepIndex} soundLock={step.soundLock} />
            ) : null}

            {step.condition && step.condition !== 'always' ? (
                <ConditionMark
                    padIndex={padIndex}
                    stepIndex={stepIndex}
                    condition={step.condition}
                    hasRatchet={hasRatchet}
                    hasProbability={hasProbability}
                    narrowSteps={narrowSteps}
                    hasSoundLock={Boolean(step.soundLock)}
                />
            ) : null}

            {hasProbability ? <ProbabilityMark /> : null}

            {hasRatchet ? <RatchetMark retriggerCount={step.retriggerCount} /> : null}
        </>
    );
};
