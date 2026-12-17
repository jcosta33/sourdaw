/**
 * Macro strip — adapts to available space.
 * Horizontal in wide contexts, grid in narrow (sidebar) contexts.
 */
import { type ReactElement } from 'react';

import { RotaryKnob } from '#/components/daw/RotaryKnob';

import { MACRO_LABELS } from '../../models/FermenterPatch';

type MacroStripProps = {
    values: readonly number[];
    onChange: (index: number, value: number) => void;
    compact?: boolean;
};

export const MacroStrip = ({ values, onChange, compact }: MacroStripProps): ReactElement => (
    <div className={compact ? 'grid w-full grid-cols-4 gap-x-1 gap-y-2' : 'flex items-center gap-2 flex-wrap'}>
        {MACRO_LABELS.map((label, i) => (
            <div key={label} className="flex min-w-0 flex-col items-center gap-1">
                <RotaryKnob
                    value={values[i] ?? 0.5}
                    onChange={(v) => onChange(i, v)}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0.5}
                    size={compact ? 'sm' : 'md'}
                    aria-label={label}
                    tone="sage"
                />
                <span aria-hidden="true" className="text-nano text-text-secondary">
                    {label}
                </span>
                <span aria-hidden="true" className="text-nano font-mono tabular-nums text-foreground">
                    {Math.round((values[i] ?? 0.5) * 100)}%
                </span>
            </div>
        ))}
    </div>
);
