import { type ReactElement } from 'react';

import { type Step } from '../../models/ToasterKit';

import { getStepCellInput } from './getStepCellInput';
import { getStepCellName } from './getStepCellName';
import { STEP_CELL_CLASSES, STEP_CELL_STYLES, getStepCellLook } from './stepCellLook';
import { StepSequencerHit } from './StepSequencerHit';
import { getStepGroupMarginClass, isAlternateBeatGroup, isBeatStart } from './StepSequencerRuler';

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
    const alternateBeat = isAlternateBeatGroup(stepIndex);
    const look = getStepCellLook({ isCurrent, beatStart, alternateBeat, stepIndex });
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
            className={`relative min-w-[19px] flex-1 cursor-pointer rounded-[10px] focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid ${groupMarginClass} ${STEP_CELL_CLASSES[look]}`}
            style={STEP_CELL_STYLES[look]}
            {...input}
        >
            {step.active ? (
                <StepSequencerHit padIndex={padIndex} stepIndex={stepIndex} step={step} isCurrent={isCurrent} />
            ) : null}

            {isCurrent ? (
                <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 rounded-[10px] border-2 border-[var(--color-accent-peach)]"
                />
            ) : null}
        </div>
    );
};
