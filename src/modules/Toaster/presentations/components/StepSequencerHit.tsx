import { type ReactElement } from 'react';

import { type DrumEngineType, type Step, type StepCondition } from '../../models/ToasterKit';

type CellPosition = { padIndex: number; stepIndex: number };

function VelocityBar({ velocity, isCurrent }: { velocity: number; isCurrent: boolean }): ReactElement {
    return (
        <div
            className="absolute bottom-[2px] left-[2px] right-[2px] rounded-[7px]"
            style={{
                height: `${velocity * 100}%`,
                background:
                    'linear-gradient(180deg, var(--pad-line), color-mix(in srgb, var(--pad-line) 67%, transparent))',
                opacity: 0.92,
                boxShadow: isCurrent
                    ? '0 0 10px color-mix(in srgb, var(--pad-line) 53%, transparent)'
                    : '0 0 6px color-mix(in srgb, var(--pad-line) 27%, transparent)',
            }}
        />
    );
}

function SoundLockMark({ padIndex, stepIndex, soundLock }: CellPosition & { soundLock: DrumEngineType }): ReactElement {
    return (
        <span
            data-testid={`toaster-step-soundlock-${padIndex}-${stepIndex}`}
            className="absolute bottom-0.5 left-0.5 right-0.5 pointer-events-none truncate text-center text-[7px] font-bold uppercase leading-none text-white/90 drop-shadow"
        >
            {soundLock.replace('-808', '').replace('-909', ' 909')}
        </span>
    );
}

function ConditionMark({ padIndex, stepIndex, condition }: CellPosition & { condition: StepCondition }): ReactElement {
    return (
        <span
            data-testid={`toaster-step-condition-${padIndex}-${stepIndex}`}
            className="absolute top-0.5 right-1 pointer-events-none max-w-[26px] truncate text-[6px] font-bold uppercase leading-none text-white/75 drop-shadow"
        >
            {condition}
        </span>
    );
}

function ProbabilityMark({ probability }: { probability: number }): ReactElement {
    const tint = 0.12 + (1 - probability) * 0.18;
    return (
        <div
            className="absolute right-1 top-1 size-1.5 rounded-full"
            style={{
                backgroundColor: `rgba(255,255,255,${0.18 + tint})`,
            }}
        />
    );
}

function RatchetMark({ retriggerCount }: { retriggerCount: number }): ReactElement {
    return <div className="absolute left-1 top-1 text-[5px] font-bold text-white/45">{retriggerCount + 1}×</div>;
}

/** Everything drawn inside a step that is on. */
export const StepSequencerHit = ({
    padIndex,
    stepIndex,
    step,
    isCurrent,
}: CellPosition & { step: Step; isCurrent: boolean }): ReactElement => (
    <>
        <VelocityBar velocity={step.velocity} isCurrent={isCurrent} />

        {step.soundLock ? <SoundLockMark padIndex={padIndex} stepIndex={stepIndex} soundLock={step.soundLock} /> : null}

        {step.condition && step.condition !== 'always' ? (
            <ConditionMark padIndex={padIndex} stepIndex={stepIndex} condition={step.condition} />
        ) : null}

        {step.probability < 1 ? <ProbabilityMark probability={step.probability} /> : null}

        {step.retriggerCount > 0 ? <RatchetMark retriggerCount={step.retriggerCount} /> : null}
    </>
);
