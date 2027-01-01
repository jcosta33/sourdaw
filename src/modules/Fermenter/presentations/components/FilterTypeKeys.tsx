/**
 * The four filter type keys, two by two. They stand for every model: the ones without types keep the stored
 * type, which can still be set, and say why it does nothing.
 */
import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { filterModeOf, filterTypeKeyNames, filterTypeNames, filterUsesType } from '../../models/FermenterFilterType';

const NO_TYPES_REASON = 'Only SVF and SEM have filter types.';

type FilterTypeKeysProps = {
    model: number;
    mode: number;
    onChoose: (mode: number) => void;
};

export const FilterTypeKeys = ({ model, mode, onChoose }: FilterTypeKeysProps): ReactElement => {
    const reason = filterUsesType(model) ? null : NO_TYPES_REASON;
    const keyNames = filterTypeKeyNames(model);

    return (
        <DeviceControlReason reason={reason}>
            {(reasonId) => (
                <DawKeySlot size="panel" columns={{ most: 2, minWidth: 64 }} role="group" aria-label="Filter type">
                    {filterTypeNames(model).map((fullName, index) => {
                        const chosen = filterModeOf(mode) === index;

                        return (
                            <Button
                                key={fullName}
                                type="button"
                                variant="segment"
                                size="panel-segment"
                                aria-label={fullName}
                                aria-pressed={chosen}
                                aria-describedby={reasonId}
                                onClick={() => onChoose(index)}
                            >
                                {/* A chosen type without effect is printed as quietly as a dimmed knob's value. */}
                                <span className={cn(reason !== null && chosen && 'text-text-tertiary')}>
                                    {keyNames[index]}
                                </span>
                            </Button>
                        );
                    })}
                </DawKeySlot>
            )}
        </DeviceControlReason>
    );
};
