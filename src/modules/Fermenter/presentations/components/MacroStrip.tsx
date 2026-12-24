/**
 * The eight macros in two rows of four: a knob to turn, and under it the name that chooses whose moves show.
 */
import { useEffect, useRef, type ReactElement } from 'react';

import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { MACRO_LABELS } from '../../models/FermenterPatch';

type MacroStripProps = {
    values: readonly number[];
    dragged?: readonly number[];
    chosen: number;
    onChoose: (index: number) => void;
    onChange: (index: number, value: number) => void;
    revealKey?: boolean;
};

// While the knob is pointed at, focused from the keyboard or dragged, here or from another surface, the value
// takes the name's place; pointing at the name brings the name back. The name's `after` box is its hit area: the
// tile's width, from the knob's foot to the tile's, placed against the tile.
const NAME_CLASS_NAME =
    'peer col-start-1 row-start-1 rounded-micro px-0.5 text-[11px] leading-[15px] after:absolute after:inset-x-0 after:bottom-0 after:h-6 group-has-[[role=slider]:is(:hover,:focus-visible,[data-dragging])]/macro:opacity-0 group-data-[pad-dragging]/macro:opacity-0 hover:opacity-100! focus-visible:opacity-100!';
const VALUE_CLASS_NAME =
    'pointer-events-none col-start-1 row-start-1 font-mono text-[11px] leading-[15px] tabular-nums text-text-primary opacity-0 group-has-[[role=slider]:is(:hover,:focus-visible,[data-dragging])]/macro:opacity-100 group-data-[pad-dragging]/macro:opacity-100 peer-hover:opacity-0! peer-focus-visible:opacity-0!';
const CHOSEN_CLASS_NAME =
    'daw-forced-on bg-choice-fill shadow-[inset_0_1px_var(--color-light-edge),inset_0_-2px_var(--color-accent-lavender)]';

/** Spoken to a decimal, so that a Shift step, a thousandth of the range, is heard; the printed value stays whole. */
function speakPercent(value: number): string {
    return `${Number((value * 100).toFixed(1))}%`;
}

function revealMacroUnit(unit: HTMLElement | null): void {
    unit?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

export const MacroStrip = ({
    values,
    dragged,
    chosen,
    onChoose,
    onChange,
    revealKey,
}: MacroStripProps): ReactElement => {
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
        <div ref={stripRef} className="grid w-full grid-cols-4 gap-y-2">
            {MACRO_LABELS.map((label, index) => {
                const value = values[index] ?? 0.5;
                const percent = `${Math.round(value * 100)}%`;
                const isChosen = index === chosen;

                return (
                    <div
                        key={label}
                        data-macro-unit={label}
                        data-pad-dragging={dragged?.includes(index) ? '' : undefined}
                        onFocus={(event) => revealMacroUnit(event.currentTarget)}
                        className={cn(
                            'group/macro relative flex min-w-0 scroll-my-2 flex-col items-center gap-1 rounded-[3px] pt-[7px] pb-[5px]',
                            isChosen && CHOSEN_CLASS_NAME
                        )}
                    >
                        <RotaryKnob
                            value={value}
                            onChange={(next) => onChange(index, next)}
                            min={0}
                            max={1}
                            step={0.01}
                            defaultValue={0.5}
                            size="panel-xs"
                            tone="lavender"
                            aria-label={label}
                            aria-valuetext={speakPercent(value)}
                        />
                        <div className="grid justify-items-center">
                            <Button
                                type="button"
                                variant="bare"
                                size="bare"
                                aria-pressed={isChosen}
                                onClick={() => onChoose(index)}
                                className={cn(
                                    NAME_CLASS_NAME,
                                    isChosen
                                        ? 'font-[450] text-text-primary'
                                        : 'font-normal text-text-tertiary hover:text-text-primary'
                                )}
                            >
                                {label}
                            </Button>
                            <span aria-hidden="true" className={VALUE_CLASS_NAME}>
                                {percent}
                            </span>
                        </div>
                    </div>
                );
            })}
        </div>
    );
};
