import { type ReactElement } from 'react';

import { SIGNAL_SECTION_INK_CLASS, signalColorStyle } from '#/components/daw/signalTintStyle';
import { cn } from '#/utils/Styles/cn';

type AdjustmentLayerNameProps = {
    name: string;
    color: string;
    /** The visible part of the band the name stands in; without one it stands at the row's left end. */
    span: { left: number; width: number } | null;
};

export const AdjustmentLayerName = ({ name, color, span }: AdjustmentLayerNameProps): ReactElement => {
    if (!span) {
        return (
            <span
                aria-hidden="true"
                className="pointer-events-none absolute left-0 top-0 max-w-full truncate px-1 text-[11px] leading-5 text-text-tertiary"
            >
                {name}
            </span>
        );
    }
    return (
        <span
            aria-hidden="true"
            className={cn(
                // Inset by the width of the widest grip at the region's end, on both sides.
                'pointer-events-none absolute top-0 truncate px-2 text-[11px] font-medium leading-5',
                SIGNAL_SECTION_INK_CLASS
            )}
            style={{ ...signalColorStyle(color), left: span.left, width: span.width }}
        >
            {name}
        </span>
    );
};
