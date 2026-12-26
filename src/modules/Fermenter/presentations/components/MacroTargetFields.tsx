/**
 * Center, Depth, Min and Max of the chosen target, typed in the row's unit.
 */
import { useId, useState, type KeyboardEvent, type ReactElement } from 'react';

import { Input } from '#/components/ui/input';

import { type FermenterMacroTarget } from '../../models/FermenterPatch';

import {
    formatMacroDepth,
    formatMacroValue,
    parseMacroValue,
    stepMacroValue,
    targetUnitName,
} from './macroTargetValue';

/** The drawn size of the four fields, which sit inside the display and so are flat. */
const FIELD_SIZE_CLASS_NAME = 'h-[26px] rounded-[3px] px-[7px] font-mono text-[11.5px] tabular-nums';

type TargetFieldProps = {
    label: string;
    paramId: string;
    value: number;
    format: (paramId: string, value: number) => string;
    onCommit: (value: number) => void;
    /** The unit a screen reader is told, for a field whose text does not carry it. */
    unit?: string | null;
};

/** Which way an arrow steps. With a modifier an arrow selects or moves the caret, and a step here has no undo. */
function arrowStepDirection(event: KeyboardEvent): 1 | -1 | null {
    if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) {
        return null;
    }
    if (event.key === 'ArrowUp') {
        return 1;
    }
    return event.key === 'ArrowDown' ? -1 : null;
}

/** Writes on Enter or on leaving the field; Escape drops what was typed. */
const TargetField = ({ label, paramId, value, format, onCommit, unit }: TargetFieldProps): ReactElement => {
    const unitId = useId();
    const written = format(paramId, value);
    // A draft belongs to the text it was typed over, so a value changed from elsewhere replaces it, for good.
    const [draft, setDraft] = useState<{ text: string; over: string } | null>(null);
    if (draft !== null && draft.over !== written) {
        setDraft(null);
    }
    const typed = draft?.over === written ? draft.text : null;

    function commit(): void {
        setDraft(null);
        if (typed === null || typed === written) {
            return;
        }
        const next = parseMacroValue(paramId, typed);
        if (next !== null) {
            onCommit(next);
        }
    }

    function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
        if (event.nativeEvent.isComposing) {
            return;
        }
        if (event.key === 'Enter') {
            commit();
        }
        if (event.key === 'Escape' && typed !== null) {
            // The device window closes on an Escape nothing has claimed.
            event.preventDefault();
            event.stopPropagation();
            setDraft(null);
        }
        const direction = arrowStepDirection(event);
        if (direction !== null) {
            event.preventDefault();
            const from = parseMacroValue(paramId, typed ?? written) ?? value;
            setDraft(null);
            onCommit(stepMacroValue(paramId, from, direction));
        }
    }

    return (
        // The unit's description stands outside the label, so that it is not part of the field's name.
        <div className="min-w-0">
            <label className="flex min-w-0 flex-col gap-1 text-[11px] leading-[15px] text-screen-label">
                {label}
                <Input
                    variant="flat"
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    spellCheck={false}
                    aria-describedby={unit ? unitId : undefined}
                    value={typed ?? written}
                    onChange={(event) => setDraft({ text: event.target.value, over: written })}
                    onBlur={commit}
                    onKeyDown={handleKeyDown}
                    className={FIELD_SIZE_CLASS_NAME}
                />
            </label>
            {unit ? (
                <span id={unitId} className="sr-only">
                    {unit}
                </span>
            ) : null}
        </div>
    );
};

type MacroTargetFieldsProps = {
    target: FermenterMacroTarget;
    onChange: (target: FermenterMacroTarget) => void;
};

export const MacroTargetFields = ({ target, onChange }: MacroTargetFieldsProps): ReactElement => {
    const paramId = String(target.target);
    const unit = targetUnitName(paramId);

    return (
        // Four across; two by two where four would cut the values.
        <div className="grid grid-cols-2 gap-2 px-2.5 pb-2.5 @min-[22rem]/moves:grid-cols-4">
            <TargetField
                label="Center"
                paramId={paramId}
                value={target.center}
                format={formatMacroValue}
                unit={unit}
                onCommit={(center) => onChange({ ...target, center })}
            />
            <TargetField
                label="Depth"
                paramId={paramId}
                value={target.depth}
                format={formatMacroDepth}
                onCommit={(depth) => onChange({ ...target, depth })}
            />
            <TargetField
                label="Min"
                paramId={paramId}
                value={target.min}
                format={formatMacroValue}
                unit={unit}
                onCommit={(min) => onChange({ ...target, min })}
            />
            <TargetField
                label="Max"
                paramId={paramId}
                value={target.max}
                format={formatMacroValue}
                unit={unit}
                onCommit={(max) => onChange({ ...target, max })}
            />
        </div>
    );
};
