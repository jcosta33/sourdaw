import { type ReactElement } from 'react';

import { Row } from '#/components/layout';

import { STEP_NAME_COLUMN_CLASS_NAME } from './stepRowGeometry';

type StepSequencerRulerProps = {
    stepCount: number;
    currentStep: number;
    isPlaying: boolean;
};

export function isBeatStart(stepIndex: number): boolean {
    return stepIndex % 4 === 0;
}

export function isAlternateBeatGroup(stepIndex: number): boolean {
    return Math.floor(stepIndex / 4) % 2 === 1;
}

export function getStepGroupMarginClass(stepIndex: number): string {
    return stepIndex > 0 && isBeatStart(stepIndex) ? 'ml-1.5' : '';
}

function StepSequencerRulerStep({ stepIndex, isCurrent }: { stepIndex: number; isCurrent: boolean }): ReactElement {
    const colorClass = isCurrent ? 'text-[var(--color-accent-peach)]' : 'text-text-tertiary';

    return (
        <div
            data-testid={`toaster-ruler-step-${stepIndex}`}
            data-beat-start={isBeatStart(stepIndex) ? 'true' : undefined}
            data-current={isCurrent ? 'true' : undefined}
            aria-current={isCurrent ? 'step' : undefined}
            className={`min-w-[19px] flex-1 text-center font-mono text-[11px] leading-[15px] tabular-nums ${colorClass} ${getStepGroupMarginClass(stepIndex)}`}
        >
            {stepIndex + 1}
        </div>
    );
}

export const StepSequencerRuler = ({ stepCount, currentStep, isPlaying }: StepSequencerRulerProps): ReactElement => {
    const stepIndices = Array.from({ length: Math.max(0, stepCount) }, (_, index) => index);

    return (
        <div
            data-testid="toaster-step-header"
            className="sticky top-0 z-10 -mr-2.5 bg-(--color-recess-floor) pt-2 pr-2.5"
        >
            <Row data-testid="toaster-step-ruler" className="h-[15px] gap-[3px]">
                <span aria-hidden="true" className={STEP_NAME_COLUMN_CLASS_NAME} />
                {stepIndices.map((stepIndex) => (
                    <StepSequencerRulerStep
                        key={`step-${stepIndex + 1}`}
                        stepIndex={stepIndex}
                        isCurrent={isPlaying && stepIndex === currentStep}
                    />
                ))}
            </Row>
        </div>
    );
};
