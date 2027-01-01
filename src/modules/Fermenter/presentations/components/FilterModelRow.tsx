/**
 * The six filter model keys at the head of the Filter tab.
 */
import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Button } from '#/components/ui/button';

import { filterModelName, filterModelOf } from '../../models/FermenterFilterType';
import { FILTER_MODEL_NAMES } from '../../models/FermenterPatch';

type FilterModelRowProps = {
    model: number;
    onChoose: (model: number) => void;
};

export const FilterModelRow = ({ model, onChoose }: FilterModelRowProps): ReactElement => (
    <DawKeySlot size="panel" role="group" aria-label="Filter model">
        {FILTER_MODEL_NAMES.map((fullName, index) => (
            <Button
                key={fullName}
                type="button"
                variant="segment"
                size="panel-segment"
                aria-label={fullName}
                aria-pressed={filterModelOf(model) === index}
                onClick={() => onChoose(index)}
            >
                {filterModelName(index)}
            </Button>
        ))}
    </DawKeySlot>
);
