/**
 * Macro strip — adapts to available space.
 * Horizontal in wide contexts, grid in narrow (sidebar) contexts.
 */
import { useEffect, useRef, type ReactElement } from 'react';

import { RotaryKnob } from '#/components/daw/RotaryKnob';

import { MACRO_LABELS } from '../../models/FermenterPatch';

type MacroStripProps = {
    values: readonly number[];
    onChange: (index: number, value: number) => void;
    compact?: boolean;
    revealKey?: boolean;
};

function revealMacroUnit(unit: HTMLElement | null): void {
    unit?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

export const MacroStrip = ({ values, onChange, compact, revealKey }: MacroStripProps): ReactElement => {
    const stripRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const activeElement = document.activeElement;
        if (!activeElement || !stripRef.current?.contains(activeElement)) {
            return;
        }
        const unit = activeElement.closest<HTMLElement>('[data-macro-unit]');
        revealMacroUnit(unit);
    }, [revealKey]);

    return (
        <div
            ref={stripRef}
            className={compact ? 'grid w-full grid-cols-4 gap-x-1 gap-y-2' : 'flex items-center gap-2 flex-wrap'}
        >
            {MACRO_LABELS.map((label, i) => (
                <div
                    key={label}
                    data-macro-unit={label}
                    onFocus={(event) => revealMacroUnit(event.currentTarget)}
                    className="flex min-w-0 scroll-my-2 flex-col items-center gap-1"
                >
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
};
