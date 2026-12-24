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
    onMacroChange: (index: number, value: number) => void;
    onMappingsChange: (index: number, mappings: FermenterMacroMapping[]) => void;
    /** A change of it scrolls a focused macro back into view. */
    revealKey?: boolean;
};

export const MacroRig = ({
    macros,
    draggedMacros,
    mappings,
    onMacroChange,
    onMappingsChange,
    revealKey,
}: MacroRigProps): ReactElement => {
    const [chosen, setChosen] = useState({ macro: 0, row: 0 });
    const allMappings = normalizeMacroMappings(mappings);
    const targets = allMappings[chosen.macro]?.targets ?? [];

    function chooseMacro(macro: number): void {
        if (macro !== chosen.macro) {
            setChosen({ macro, row: 0 });
        }
    }

    function changeTargets(next: FermenterMacroTarget[], row: number): void {
        setChosen({ macro: chosen.macro, row });
        onMappingsChange(
            chosen.macro,
            allMappings.map((mapping, index) => (index === chosen.macro ? { targets: next } : mapping))
        );
    }

    return (
        <div className="flex min-w-0 flex-1 flex-col gap-2.5">
            <MacroStrip
                values={macros}
                dragged={draggedMacros}
                chosen={chosen.macro}
                onChoose={chooseMacro}
                onChange={onMacroChange}
                revealKey={revealKey}
            />
            <MacroMoves
                macroName={MACRO_LABELS[chosen.macro] ?? ''}
                targets={targets}
                chosenRow={chosen.row}
                onChooseRow={(row) => setChosen({ macro: chosen.macro, row })}
                onChange={changeTargets}
            />
        </div>
    );
};
