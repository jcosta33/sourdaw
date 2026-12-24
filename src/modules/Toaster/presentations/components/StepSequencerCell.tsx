import { type ReactElement } from 'react';

import { type Step } from '../../models/ToasterKit';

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

const STEP_HEIGHT = 28;

function getStepCellSurfaceClass({
    isCurrent,
    beatStart,
    alternateBeat,
    stepIndex,
}: {
    isCurrent: boolean;
    beatStart: boolean;
    alternateBeat: boolean;
    stepIndex: number;
}): string {
    if (isCurrent) {
        return 'border border-transparent';
    }
    if (beatStart && stepIndex > 0) {
        return 'border border-[var(--color-border-soft)] border-l-2 border-l-[var(--color-border-active)] bg-surface-raised';
    }
    if (alternateBeat) {
        return 'border border-[var(--color-border-hairline)] bg-surface-well';
    }
    return 'border border-[var(--color-border-soft)] bg-surface-raised';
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
    const alternateBeat = isAlternateBeatGroup(stepIndex);
    const groupMarginClass = getStepGroupMarginClass(stepIndex);
    const surfaceClass = getStepCellSurfaceClass({
        isCurrent,
        beatStart,
        alternateBeat,
        stepIndex,
    });
    const probabilityTint = step.active ? 0.12 + (1 - step.probability) * 0.18 : 0;

    return (
        <div
            role="checkbox"
            tabIndex={0}
            aria-checked={step.active}
            data-testid={`toaster-step-${padIndex}-${stepIndex}`}
            data-beat-start={beatStart ? 'true' : undefined}
            data-current={isCurrent ? 'true' : undefined}
            aria-label={`${padName} step ${stepIndex + 1}${
                step.active ? `, on, velocity ${Math.round(step.velocity * 100)}%` : ', off'
            }${step.soundLock ? `, sound lock ${step.soundLock}` : ''}${
                step.retriggerCount > 0 ? `, ratchet ${step.retriggerCount + 1}x` : ''
            }${step.condition && step.condition !== 'always' ? `, condition ${step.condition}` : ''}${
                step.probability < 1 ? `, probability ${Math.round(step.probability * 100)}%` : ''
            }${step.microTiming !== 0 ? `, nudge ${Math.round(step.microTiming * 100)}%` : ''}`}
            title="Click to toggle · Alt-drag up/down to set velocity · Right-click or press L to sound-lock"
            className={`relative min-w-[19px] flex-1 cursor-pointer rounded-[10px] transition-colors ${groupMarginClass} ${surfaceClass}`}
            style={{
                height: STEP_HEIGHT,
                background: isCurrent
                    ? 'color-mix(in srgb, var(--color-accent-peach) 22%, var(--color-bg-panelInset))'
                    : undefined,
                boxShadow: isCurrent
                    ? '0 0 12px color-mix(in srgb, var(--color-accent-peach) 45%, transparent)'
                    : undefined,
            }}
            onPointerDown={(event) => onPointerDown(padIndex, stepIndex, event)}
            onContextMenu={(event) => {
                event.preventDefault();
                onOpenMenu(padIndex, stepIndex, event.clientX, event.clientY);
            }}
            onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onToggle(padIndex, stepIndex);
                } else if (event.key === 'l' || event.key === 'L' || event.key === 'ContextMenu') {
                    event.preventDefault();
                    const rect = event.currentTarget.getBoundingClientRect();
                    onOpenMenu(padIndex, stepIndex, rect.left, rect.bottom);
                }
            }}
        >
            {step.active ? (
                <div
                    className="absolute bottom-[2px] left-[2px] right-[2px] rounded-[7px] transition-all"
                    style={{
                        height: `${step.velocity * 100}%`,
                        background:
                            'linear-gradient(180deg, var(--pad-line), color-mix(in srgb, var(--pad-line) 67%, transparent))',
                        opacity: 0.92,
                        boxShadow: isCurrent
                            ? '0 0 10px color-mix(in srgb, var(--pad-line) 53%, transparent)'
                            : '0 0 6px color-mix(in srgb, var(--pad-line) 27%, transparent)',
                    }}
                />
            ) : null}

            {step.active && step.soundLock ? (
                <span
                    data-testid={`toaster-step-soundlock-${padIndex}-${stepIndex}`}
                    className="absolute bottom-0.5 left-0.5 right-0.5 pointer-events-none truncate text-center text-[7px] font-bold uppercase leading-none text-white/90 drop-shadow"
                >
                    {step.soundLock.replace('-808', '').replace('-909', ' 909')}
                </span>
            ) : null}

            {step.active && step.condition && step.condition !== 'always' ? (
                <span
                    data-testid={`toaster-step-condition-${padIndex}-${stepIndex}`}
                    className="absolute top-0.5 right-1 pointer-events-none max-w-[26px] truncate text-[6px] font-bold uppercase leading-none text-white/75 drop-shadow"
                >
                    {step.condition}
                </span>
            ) : null}

            {step.active && step.probability < 1 ? (
                <div
                    className="absolute right-1 top-1 size-1.5 rounded-full"
                    style={{
                        backgroundColor: `rgba(255,255,255,${0.18 + probabilityTint})`,
                    }}
                />
            ) : null}

            {step.active && step.retriggerCount > 0 ? (
                <div className="absolute left-1 top-1 text-[5px] font-bold text-white/45">
                    {step.retriggerCount + 1}×
                </div>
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
