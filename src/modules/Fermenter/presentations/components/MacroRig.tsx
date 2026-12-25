/**
 * The macros and the moves of the chosen one.
 */
import { useState, type ReactElement } from 'react';

import { MACRO_LABELS, type FermenterMacroMapping, type FermenterMacroTarget } from '../../models/FermenterPatch';

import { MacroMoves } from './MacroMoves';
import { MacroStrip } from './MacroStrip';
import { normalizeMacroMappings } from './macroTargets';

type MacroRigProps = {
    macros: readonly number[];
    /** The macros another surface is dragging, which show their values as a dragged knob does. */
    draggedMacros?: readonly number[];
    mappings?: readonly FermenterMacroMapping[];
    /** The macro whose moves are listed. */
    chosenMacro: number;
    onChooseMacro: (index: number) => void;
    onMacroChange: (index: number, value: number) => void;
    onMappingsChange: (index: number, mappings: FermenterMacroMapping[]) => void;
    /** A change of it scrolls a focused macro back into view. */
    revealKey?: boolean;
};

export const MacroRig = ({
    macros,
    draggedMacros,
    mappings,
    chosenMacro,
    onChooseMacro,
    onMacroChange,
    onMappingsChange,
    revealKey,
}: MacroRigProps): ReactElement => {
    const [chosenRow, setChosenRow] = useState(0);
    const allMappings = normalizeMacroMappings(mappings);
    const targets = allMappings[chosenMacro]?.targets ?? [];

    function chooseMacro(macro: number): void {
        if (macro !== chosenMacro) {
            onChooseMacro(macro);
            setChosenRow(0);
        }
    }

    function changeTargets(next: FermenterMacroTarget[], row: number): void {
        setChosenRow(row);
        onMappingsChange(
            chosenMacro,
            allMappings.map((mapping, index) => (index === chosenMacro ? { targets: next } : mapping))
        );
    }

    return (
        <div className="flex min-w-0 flex-1 flex-col gap-2.5">
            <MacroStrip
                values={macros}
                dragged={draggedMacros}
                chosen={chosenMacro}
                onChoose={chooseMacro}
                onChange={onMacroChange}
                revealKey={revealKey}
            />
            <MacroMoves
                macroName={MACRO_LABELS[chosenMacro] ?? ''}
                targets={targets}
                chosenRow={chosenRow}
                onChooseRow={setChosenRow}
                onChange={changeTargets}
            />
        </div>
    );
};
