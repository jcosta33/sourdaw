import { type ReactElement } from 'react';

import { Plus } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { NUMBER_FIELD_CLASS_NAME } from '../helpers/numberFieldClassName';
import { TEMPO_MAP_COLUMNS_CLASS_NAME, TEMPO_MAP_GUTTER_CLASS_NAME } from '../helpers/tempoMapColumnsClassName';
import { type TempoEditorState } from '../hooks/useTempoEditorState';

type NumberColumnProps = {
    id: string;
    label: string;
    value: string;
    onChange: (value: string) => void;
    min: number;
    max?: number;
    step: number;
    name: string;
};

const NumberColumn = ({ id, label, value, onChange, min, max, step, name }: NumberColumnProps): ReactElement => (
    <Stack gap={0.5} className="min-w-0">
        <label htmlFor={id} className="text-[11px] font-medium leading-none text-muted-foreground">
            {label}
        </label>
        <DawCompactInput
            id={id}
            type="number"
            value={value}
            onChange={(event) => onChange(event.target.value)}
            size="micro"
            align="center"
            className={cn('w-full', NUMBER_FIELD_CLASS_NAME)}
            min={min}
            max={max}
            step={step}
            placeholder={label}
            aria-label={name}
        />
    </Stack>
);

const CurveColumn = ({ time }: { time: TempoEditorState }): ReactElement => (
    <Stack gap={0.5} className="min-w-0">
        <label htmlFor="tempo-map-new-curve" className="text-[11px] font-medium leading-none text-muted-foreground">
            Curve
        </label>
        <DawCompactSelect
            id="tempo-map-new-curve"
            value={time.newCurve}
            onChange={(event) => {
                // The two options below are the only values this select can report.
                if (event.target.value === 'linear') {
                    time.setNewCurve('linear');
                    return;
                }
                time.setNewCurve('instant');
            }}
            className="w-full"
            aria-label="New tempo change curve type"
        >
            <option value="instant">instant</option>
            <option value="linear">linear</option>
        </DawCompactSelect>
    </Stack>
);

export const TempoMapAddRow = ({ time }: { time: TempoEditorState }): ReactElement => (
    <div
        className={cn(
            TEMPO_MAP_COLUMNS_CLASS_NAME,
            TEMPO_MAP_GUTTER_CLASS_NAME,
            // The bottom padding keeps the fields' focus rings inside the clipped box.
            'mt-2 items-end overflow-hidden border-t border-border pt-2 pb-0.5'
        )}
    >
        <NumberColumn
            id="tempo-map-new-beat"
            label="Beat"
            value={time.newBeat}
            onChange={time.setNewBeat}
            min={0}
            step={1}
            name="New tempo change beat"
        />
        <NumberColumn
            id="tempo-map-new-bpm"
            label="BPM"
            value={time.newTempo}
            onChange={time.setNewTempo}
            min={20}
            max={999}
            step={0.1}
            name="New tempo change BPM"
        />
        <CurveColumn time={time} />
        <Button
            variant="ghost"
            size="icon-xs"
            onClick={time.handleAddTempoChange}
            aria-label="Add tempo change"
            className="size-6"
        >
            <Plus className="size-3" />
        </Button>
    </div>
);
