import { type CSSProperties, type ReactElement } from 'react';

import { type Step } from '../../models/ToasterKit';

import { getStepCellInput } from './getStepCellInput';
import { getStepCellName } from './getStepCellName';
import { StepSequencerHit } from './StepSequencerHit';
import { getStepGroupMarginClass, isBeatStart } from './StepSequencerRuler';

type StepSequencerCellProps = {
    padIndex: number;
    stepIndex: number;
    padName: string;
    step: Step;
    isCurrent: boolean;
    onPointerDown: (padIndex: number, stepIndex: number, event: React.PointerEvent<HTMLDivElement>) => void;
    onToggle: (padIndex: number, stepIndex: number) => void;
    onOpenMenu: (padIndex: number, stepIndex: number, x: number, y: number) => void;
};

type StepStrengthStyle = CSSProperties & { '--pad-step-strength': number };

function getStepStrengthStyle(velocity: number): StepStrengthStyle {
    return { '--pad-step-strength': velocity };
}

export const StepSequencerCell = ({
    padIndex,
    stepIndex,
    padName,
    step,
    isCurrent,
    onPointerDown,
    onToggle,
    onOpenMenu,
}: StepSequencerCellProps): ReactElement => {
    const beatStart = isBeatStart(stepIndex);
    const groupMarginClass = getStepGroupMarginClass(stepIndex);
    const input = getStepCellInput({ padIndex, stepIndex, onPointerDown, onToggle, onOpenMenu });

    return (
        <div
            role="checkbox"
            tabIndex={0}
            aria-checked={step.active}
            data-testid={`toaster-step-${padIndex}-${stepIndex}`}
            data-beat-start={beatStart ? 'true' : undefined}
            data-current={isCurrent ? 'true' : undefined}
            aria-label={getStepCellName(padName, stepIndex, step)}
            title="Click to toggle · Alt-drag up/down to set velocity · Right-click or press L to sound-lock"
            // The outline is inset: the well's sticky names and ruler would cover one drawn outside.
            className={`toaster-step relative h-[19px] min-w-[19px] flex-1 cursor-pointer rounded-micro focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid ${groupMarginClass}`}
            style={step.active ? getStepStrengthStyle(step.velocity) : undefined}
            {...input}
        >
            {step.active ? <StepSequencerHit padIndex={padIndex} stepIndex={stepIndex} step={step} /> : null}
        </div>
    );
};
