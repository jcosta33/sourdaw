import { type CSSProperties } from 'react';

export type StepCellLook = 'current' | 'alternate-beat' | 'plain';

type StepCellFacts = {
    isCurrent: boolean;
    alternateBeat: boolean;
};

export function getStepCellLook({ isCurrent, alternateBeat }: StepCellFacts): StepCellLook {
    if (isCurrent) {
        return 'current';
    }
    if (alternateBeat) {
        return 'alternate-beat';
    }
    return 'plain';
}

export const STEP_CELL_CLASSES: Record<StepCellLook, string> = {
    current: 'border border-transparent',
    'alternate-beat': 'border border-[var(--color-edge-sheet)] bg-surface-well',
    plain: 'border border-[var(--color-edge-sheet)] bg-surface-raised',
};

const RESTING_STYLE: CSSProperties = { height: 19 };

export const STEP_CELL_STYLES: Record<StepCellLook, CSSProperties> = {
    current: {
        ...RESTING_STYLE,
        background: 'color-mix(in srgb, var(--color-accent-peach) 22%, var(--color-bg-panelInset))',
        boxShadow: '0 0 12px color-mix(in srgb, var(--color-accent-peach) 45%, transparent)',
    },
    'alternate-beat': RESTING_STYLE,
    plain: RESTING_STYLE,
};
