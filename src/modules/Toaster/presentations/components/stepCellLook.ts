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
