import { type CSSProperties } from 'react';

export type StepCellLook = 'current' | 'beat-start' | 'alternate-beat' | 'plain';

type StepCellFacts = {
    isCurrent: boolean;
    beatStart: boolean;
    alternateBeat: boolean;
    stepIndex: number;
};

export function getStepCellLook({ isCurrent, beatStart, alternateBeat, stepIndex }: StepCellFacts): StepCellLook {
    if (isCurrent) {
        return 'current';
    }
    // The first step opens the row, so it draws no beat divider.
    if (beatStart && stepIndex > 0) {
        return 'beat-start';
    }
    if (alternateBeat) {
        return 'alternate-beat';
    }
    return 'plain';
}

export const STEP_CELL_CLASSES: Record<StepCellLook, string> = {
    current: 'border border-transparent',
    'beat-start':
        'border border-[var(--color-border-soft)] border-l-2 border-l-[var(--color-border-active)] bg-surface-raised',
    'alternate-beat': 'border border-[var(--color-border-hairline)] bg-surface-well',
    plain: 'border border-[var(--color-border-soft)] bg-surface-raised',
};

const RESTING_STYLE: CSSProperties = { height: 19 };

export const STEP_CELL_STYLES: Record<StepCellLook, CSSProperties> = {
    current: {
        ...RESTING_STYLE,
        background: 'color-mix(in srgb, var(--color-accent-peach) 22%, var(--color-bg-panelInset))',
        boxShadow: '0 0 12px color-mix(in srgb, var(--color-accent-peach) 45%, transparent)',
    },
    'beat-start': RESTING_STYLE,
    'alternate-beat': RESTING_STYLE,
    plain: RESTING_STYLE,
};
