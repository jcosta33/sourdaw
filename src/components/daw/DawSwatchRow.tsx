import { type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

type DawSwatchRowProps = ClosedProps<{
    /**
     * `paint` is the colour a chip is drawn with, given only where that differs from its value. `isDefault`
     * marks the chip for no colour of its own.
     */
    colors: readonly { value: string; label: string; paint?: string; isDefault?: boolean }[];
    value: string | undefined;
    onChange: (value: string) => void;
    /** Spreads the chips over the full width on one line, in place of wrapping. */
    spread?: boolean;
}>;

// An 18px square whose press area reaches 2px past it on each side, so it meets its neighbour's 4px away.
const CHIP_CLASS_NAME =
    "relative size-[18px] shrink-0 cursor-pointer rounded-[3px] after:absolute after:-inset-0.5 after:content-[''] not-aria-pressed:hover:ring-1 not-aria-pressed:hover:ring-foreground/30 focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-ring";

// The chosen chip: a 1.5px line at its edge, then a gap in the sheet's tone to 4px.
const CHOSEN_CLASS_NAME =
    'aria-pressed:shadow-[inset_0_0_0_1.5px_var(--color-text-primary),inset_0_0_0_4px_var(--surface-base)]';

// The default chip is nearly the menu's own colour in dark, so a thin line shows where it is until it is chosen.
const DEFAULT_CLASS_NAME = 'not-aria-pressed:shadow-[inset_0_0_0_1px_var(--color-choice-idle)]';

// Forced colours drop the shadow. A square inside the chip stands for it, clear of the focus line at its edge.
const FORCED_CHOSEN_CLASS_NAME =
    'forced-colors:aria-pressed:before:absolute forced-colors:aria-pressed:before:inset-1 forced-colors:aria-pressed:before:outline-solid forced-colors:aria-pressed:before:outline-2 forced-colors:aria-pressed:before:-outline-offset-2 forced-colors:aria-pressed:before:outline-[Highlight]';

/** The chip's colour, taken a little toward the edge colour. */
const chipColor = (color: string): string => `color-mix(in oklab, ${color} 85%, var(--color-track-strip-mix))`;

export const DawSwatchRow = ({ colors, value, onChange, spread = false }: DawSwatchRowProps): ReactElement => (
    <div className={spread ? 'flex justify-between gap-1' : 'flex flex-wrap gap-1'}>
        {colors.map((color) => (
            <button
                key={color.value}
                type="button"
                aria-pressed={color.value === value}
                aria-label={color.label}
                className={cn(
                    CHIP_CLASS_NAME,
                    color.isDefault ? DEFAULT_CLASS_NAME : undefined,
                    CHOSEN_CLASS_NAME,
                    FORCED_EDGE_CLASS_NAME,
                    FORCED_CHOSEN_CLASS_NAME
                )}
                style={{ backgroundColor: chipColor(color.paint ?? color.value) }}
                onClick={() => onChange(color.value)}
            />
        ))}
    </div>
);
