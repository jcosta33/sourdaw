import { type ReactElement } from 'react';

import { Row } from '#/components/layout';

type StepSequencerRulerProps = {
    stepCount: number;
    stepsPerBar: number;
    bars: number;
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

export function getBeatGroupLabel(stepIndex: number, stepsPerBar: number, bars: number): string {
    if (bars > 1 && stepsPerBar > 0) {
        const bar = Math.floor(stepIndex / stepsPerBar) + 1;
        const beatInBar = Math.floor((stepIndex % stepsPerBar) / 4) + 1;
        return `${bar}.${beatInBar}`;
    }

    const beatInBar = Math.floor(stepIndex / 4) + 1;
    return `B${beatInBar}`;
}

function getRulerStepClass({
    isCurrent,
    beatStart,
    alternateBeat,
}: {
    isCurrent: boolean;
    beatStart: boolean;
    alternateBeat: boolean;
}): string {
    if (isCurrent) {
        return 'bg-[var(--color-accent-peach)] daw-forced-on text-surface-raised';
    }
    if (beatStart) {
        return 'border-t-2 border-t-[var(--color-accent-peach)] bg-surface-raised text-foreground font-bold';
    }
    if (alternateBeat) {
        return 'bg-surface-well text-text-secondary font-medium';
    }
    return 'bg-surface-raised text-text-secondary font-medium';
}

export const StepSequencerRuler = ({
    stepCount,
    stepsPerBar,
    bars,
    currentStep,
    isPlaying,
}: StepSequencerRulerProps): ReactElement => {
    const stepIndices = Array.from({ length: Math.max(0, stepCount) }, (_, index) => index);
    const hasValidCurrentStep = stepCount > 0 && currentStep >= 0 && currentStep < stepCount;
    const readoutValue = hasValidCurrentStep ? `${currentStep + 1}/${stepCount}` : '—';
    const readoutValueClass = isPlaying
        ? 'font-mono text-[10px] font-semibold tabular-nums text-[var(--color-accent-peach)]'
        : 'font-mono text-[10px] font-semibold tabular-nums text-foreground';

    return (
        <div
            data-testid="toaster-step-header"
            className="sticky top-0 z-10 mb-2 border-b border-[var(--color-border-soft)] bg-[var(--color-bg-panelInset)] px-3 pb-2 pt-3"
        >
            <div className="mb-1.5 text-[11px] leading-4 text-text-secondary">
                Click to toggle · Alt-drag a step up/down to set velocity · Right-click or press L to sound-lock engine
            </div>

            <div data-testid="toaster-step-ruler">
                <Row align="end" gap={2}>
                    <Row
                        data-testid="toaster-step-readout"
                        justify="between"
                        align="center"
                        shrink={false}
                        className="toaster-step-label h-8 w-[88px] gap-1 whitespace-nowrap rounded-[14px] px-1.5"
                    >
                        <span className="text-[9px] font-medium uppercase tracking-[0.06em] text-text-secondary">
                            Step
                        </span>
                        <span className={readoutValueClass}>{readoutValue}</span>
                    </Row>

                    <Row align="stretch" grow gap={1}>
                        {stepIndices.map((stepIndex) => {
                            const stepNumber = stepIndex + 1;
                            const beatStart = isBeatStart(stepIndex);
                            const alternateBeat = isAlternateBeatGroup(stepIndex);
                            const isCurrent = isPlaying && stepIndex === currentStep;
                            const groupMarginClass = getStepGroupMarginClass(stepIndex);
                            const surfaceClass = getRulerStepClass({ isCurrent, beatStart, alternateBeat });
                            const beatLabelClass = isCurrent
                                ? 'h-3 flex items-center text-[9px] leading-none tracking-tight text-surface-raised'
                                : 'h-3 flex items-center text-[9px] leading-none tracking-tight text-[var(--color-accent-peach)]';

                            return (
                                <div
                                    key={`step-${stepNumber}`}
                                    data-testid={`toaster-ruler-step-${stepIndex}`}
                                    data-beat-start={beatStart ? 'true' : undefined}
                                    data-current={isCurrent ? 'true' : undefined}
                                    aria-current={isCurrent ? 'step' : undefined}
                                    className={`min-w-[19px] flex-1 flex flex-col items-center justify-end py-0.5 rounded-[6px] tabular-nums ${groupMarginClass} ${surfaceClass}`}
                                >
                                    <span className={beatLabelClass}>
                                        {beatStart ? (
                                            getBeatGroupLabel(stepIndex, stepsPerBar, bars)
                                        ) : (
                                            <span aria-hidden="true">&nbsp;</span>
                                        )}
                                    </span>
                                    <span className="text-[10px] leading-tight">{stepNumber}</span>
                                </div>
                            );
                        })}
                    </Row>
                </Row>
            </div>
        </div>
    );
};
