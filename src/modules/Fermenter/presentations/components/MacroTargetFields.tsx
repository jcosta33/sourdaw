/**
 * Center, Depth, Min and Max of the chosen target, typed in the row's unit.
 */
import { useState, type KeyboardEvent, type ReactElement } from 'react';

import { Input } from '#/components/ui/input';

import { type FermenterMacroTarget } from '../../models/FermenterPatch';

import { formatMacroDepth, formatMacroValue, parseMacroValue, stepMacroValue } from './macroTargetValue';

/** The drawn size of the four fields, which sit inside the display and so are flat. */
const FIELD_SIZE_CLASS_NAME = 'h-[26px] rounded-[3px] px-[7px] font-mono text-[11.5px] tabular-nums';

type TargetFieldProps = {
    label: string;
    paramId: string;
    value: number;
    format: (paramId: string, value: number) => string;
    onCommit: (value: number) => void;
};

/** Writes on Enter or on leaving the field; Escape drops what was typed. */
const TargetField = ({ label, paramId, value, format, onCommit }: TargetFieldProps): ReactElement => {
    const written = format(paramId, value);
    // A draft belongs to the text it was typed over, so a value changed from elsewhere replaces it.
    const [draft, setDraft] = useState<{ text: string; over: string } | null>(null);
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
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            const from = parseMacroValue(paramId, typed ?? written) ?? value;
            setDraft(null);
            onCommit(stepMacroValue(paramId, from, event.key === 'ArrowUp' ? 1 : -1));
        }
    }

    return (
        <label className="flex min-w-0 flex-col gap-1 text-[11px] leading-[15px] text-screen-label">
            {label}
            <Input
                variant="flat"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                spellCheck={false}
                value={typed ?? written}
                onChange={(event) => setDraft({ text: event.target.value, over: written })}
                onBlur={commit}
                onKeyDown={handleKeyDown}
                className={FIELD_SIZE_CLASS_NAME}
            />
        </label>
    );
};

type MacroTargetFieldsProps = {
    target: FermenterMacroTarget;
    onChange: (target: FermenterMacroTarget) => void;
};

export const MacroTargetFields = ({ target, onChange }: MacroTargetFieldsProps): ReactElement => {
    const paramId = String(target.target);

    return (
        // Four across; two by two where four would cut the values.
        <div className="grid grid-cols-2 gap-2 px-2.5 pb-2.5 @min-[22rem]/moves:grid-cols-4">
            <TargetField
                label="Center"
                paramId={paramId}
                value={target.center}
                format={formatMacroValue}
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
                onCommit={(min) => onChange({ ...target, min })}
            />
            <TargetField
                label="Max"
                paramId={paramId}
                value={target.max}
                format={formatMacroValue}
                onCommit={(max) => onChange({ ...target, max })}
            />
        </div>
    );
};
