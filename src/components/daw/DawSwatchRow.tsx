import { type CSSProperties, type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { signalColorStyle } from './signalTintStyle';

type ChipTone = 'track' | 'section';

type DawSwatchRowProps = ClosedProps<{
    /** `paint` is the colour a chip's tone is taken from, given only where that differs from its value. */
    colors: readonly { value: string; label: string; paint?: string }[];
    value: string | undefined;
    onChange: (value: string) => void;
    /** Whose colour line a chip shows: a track's strip, or the line along the top of a section. */
    tone?: ChipTone;
    /** Spreads the chips over the full width on one line, in place of wrapping. */
    spread?: boolean;
}>;

// An 18px square whose press area reaches 2px past it on each side, so it meets its neighbour's 4px away.
const CHIP_CLASS_NAME =
    "relative size-[18px] shrink-0 cursor-pointer rounded-[3px] after:absolute after:-inset-0.5 after:content-[''] not-aria-pressed:hover:ring-1 not-aria-pressed:hover:ring-foreground/30 focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-ring";

// The chosen chip: a 1.5px line at its edge, then a gap in the sheet's tone to 4px.
const CHOSEN_CLASS_NAME =
    'aria-pressed:shadow-[inset_0_0_0_1.5px_var(--color-text-primary),inset_0_0_0_4px_var(--surface-base)]';

// Forced colours drop the shadow. A square inside the chip stands for it, clear of the focus line at its edge.
const FORCED_CHOSEN_CLASS_NAME =
    'forced-colors:aria-pressed:before:absolute forced-colors:aria-pressed:before:inset-1 forced-colors:aria-pressed:before:outline-solid forced-colors:aria-pressed:before:outline-2 forced-colors:aria-pressed:before:-outline-offset-2 forced-colors:aria-pressed:before:outline-[Highlight]';

const trackColorStyle = (color: string): CSSProperties & { '--track-color': string } => ({ '--track-color': color });

/** How each tone fills a chip from a colour. */
const CHIP_TONES: Record<ChipTone, { className: string; style: (color: string) => CSSProperties }> = {
    track: { className: 'track-color-chip', style: trackColorStyle },
    // At the share a section's own line keeps, a chip is too dim to stand on the menu in dark.
    section: {
        className: 'bg-[color:color-mix(in_oklab,var(--signal)_85%,var(--color-timeline-section-line))]',
        style: signalColorStyle,
    },
};

export const DawSwatchRow = ({
    colors,
    value,
    onChange,
    tone = 'track',
    spread = false,
}: DawSwatchRowProps): ReactElement => (
    <div className={spread ? 'flex justify-between gap-1' : 'flex flex-wrap gap-1'}>
        {colors.map((color) => (
            <button
                key={color.value}
                type="button"
                aria-pressed={color.value === value}
                aria-label={color.label}
                className={cn(
                    CHIP_CLASS_NAME,
                    CHIP_TONES[tone].className,
                    CHOSEN_CLASS_NAME,
                    FORCED_EDGE_CLASS_NAME,
                    FORCED_CHOSEN_CLASS_NAME
                )}
                style={CHIP_TONES[tone].style(color.paint ?? color.value)}
                onClick={() => onChange(color.value)}
            />
        ))}
    </div>
);
