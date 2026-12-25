import { type ReactElement } from 'react';

import { Check } from 'lucide-react';

import { type ClosedProps } from '#/components/closedProps';

type DawSwatchRowProps = ClosedProps<{
    /** `paint` is the colour a chip is drawn with, given only where that differs from its value. */
    colors: readonly { value: string; label: string; paint?: string }[];
    value: string | undefined;
    onChange: (value: string) => void;
}>;

/**
 * White below Lab lightness 49.4 and black above it, worked out by the browser so that a chip
 * painted with a CSS variable gets the right tick too.
 */
const tickColor = (color: string): string => `lab(from ${color} calc((49.4 - l) * 1000) 0 0)`;

export const DawSwatchRow = ({ colors, value, onChange }: DawSwatchRowProps): ReactElement => (
    <div className="flex flex-wrap gap-1">
        {colors.map((color) => {
            const chosen = color.value === value;
            const paint = color.paint ?? color.value;
            return (
                <button
                    key={color.value}
                    type="button"
                    aria-pressed={chosen}
                    aria-label={color.label}
                    className="relative flex size-4 shrink-0 after:absolute after:-inset-[3px] after:content-[''] cursor-pointer items-center justify-center rounded-full border border-white/14 not-aria-pressed:hover:ring-1 not-aria-pressed:hover:ring-foreground/30 focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-ring aria-pressed:focus-visible:outline-offset-3 aria-pressed:ring-2 aria-pressed:ring-swatch-ring aria-pressed:ring-offset-1 aria-pressed:ring-offset-(--surface-plate-top)"
                    style={{ backgroundColor: paint, color: tickColor(paint) }}
                    onClick={() => onChange(color.value)}
                >
                    {chosen ? <Check className="size-3" strokeWidth={3} aria-hidden="true" /> : null}
                </button>
            );
        })}
    </div>
);
