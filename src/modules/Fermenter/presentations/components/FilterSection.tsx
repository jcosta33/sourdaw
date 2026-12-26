/**
 * The Filter tab: the model keys, the picture of the filter's response, then its knobs and types. The picture
 * takes the height the others leave.
 */
import { type ReactElement } from 'react';

import { readableFilterValue } from '../../models/FermenterFilterResponse';
import { type ReadPatchValue } from '../hooks/readPatchValue';

import { FilterControlRow, type FilterControlRowProps } from './FilterControlRow';
import { FilterDisplay } from './FilterDisplay';
import { FilterModelRow } from './FilterModelRow';

type FilterSectionProps = Omit<FilterControlRowProps, 'rotaryKnob'> & {
    rotaryKnob?: FilterControlRowProps['rotaryKnob'];
    onModelChange: (model: number) => void;
    readPatchValue: ReadPatchValue;
};

export const FilterSection = ({
    rotaryKnob,
    onModelChange,
    readPatchValue,
    ...props
}: FilterSectionProps): ReactElement => {
    const model = readableFilterValue('filterModel', props.model);
    const mode = readableFilterValue('filterMode', props.mode);
    const cutoff = readableFilterValue('filterCutoff', props.cutoff);
    const resonance = readableFilterValue('filterResonance', props.resonance);

    return (
        <div className="flex min-w-0 flex-1 flex-col gap-3.5">
            <div className="flex min-w-0 flex-1 flex-col gap-2.5">
                <FilterModelRow model={model} onChoose={onModelChange} />
                <FilterDisplay
                    model={model}
                    mode={mode}
                    cutoff={cutoff}
                    resonance={resonance}
                    onCutoffChange={props.onCutoffChange}
                    onResonanceChange={props.onResonanceChange}
                    readPatchValue={readPatchValue}
                />
            </div>
            <FilterControlRow
                {...props}
                rotaryKnob={rotaryKnob}
                model={model}
                mode={mode}
                cutoff={cutoff}
                resonance={resonance}
                drive={readableFilterValue('filterDrive', props.drive)}
                envAmount={readableFilterValue('filterEnvAmount', props.envAmount)}
                keytrack={readableFilterValue('filterKeytrack', props.keytrack)}
            />
        </div>
    );
};
