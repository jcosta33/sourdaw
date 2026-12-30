import { type CSSProperties, type ReactElement } from 'react';

import { type Step } from '../../models/ToasterKit';

import { getStepCellInput } from './getStepCellInput';
import { getStepCellName } from './getStepCellName';
import { StepSequencerHit } from './StepSequencerHit';
import { getStepGroupMarginClass, isBeatStart } from './StepSequencerRuler';
import { type StepCardAnchor } from './useStepCardPlacement';

type StepSequencerCellProps = {
    padIndex: number;
    stepIndex: number;
    padName: string;
    step: Step;
    isCurrent: boolean;
    narrowSteps: boolean;
    onPointerDown: (
        padIndex: number,
        stepIndex: number,
        startVelocity: number,
        event: React.PointerEvent<HTMLDivElement>
    ) => void;
    onToggle: (padIndex: number, stepIndex: number) => void;
    onSetVelocity: (padIndex: number, stepIndex: number, velocity: number) => void;
    onOpenMenu: (padIndex: number, stepIndex: number, anchor: StepCardAnchor) => void;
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
    narrowSteps,
    onPointerDown,
    onToggle,
    onSetVelocity,
    onOpenMenu,
}: StepSequencerCellProps): ReactElement => {
    const beatStart = isBeatStart(stepIndex);
    const groupMarginClass = getStepGroupMarginClass(stepIndex);
    const input = getStepCellInput({
        padIndex,
        stepIndex,
        step,
        onPointerDown,
        onToggle,
        onSetVelocity,
        onOpenMenu,
    });

    return (
        <div
            role="checkbox"
            tabIndex={0}
            aria-checked={step.active}
            data-testid={`toaster-step-${padIndex}-${stepIndex}`}
            data-beat-start={beatStart ? 'true' : undefined}
            data-current={isCurrent ? 'true' : undefined}
            aria-label={getStepCellName(padName, stepIndex, step)}
            title="Click to toggle · Alt-drag or Alt+Up/Down to set velocity · Right-click or press L for step settings"
            // The outline is inset: the well's sticky names and ruler would cover one drawn outside.
            className={`toaster-step relative h-[19px] min-w-[19px] flex-1 cursor-pointer rounded-micro focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid ${groupMarginClass}`}
            style={step.active ? getStepStrengthStyle(step.velocity) : undefined}
            {...input}
        >
            {step.active ? (
                <StepSequencerHit padIndex={padIndex} stepIndex={stepIndex} step={step} narrowSteps={narrowSteps} />
            ) : null}
        </div>
    );
};
