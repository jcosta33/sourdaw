import { type ComponentProps, type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';
import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';

type DawKeySlotProps = ClosedProps<ComponentProps<'div'>> & {
    /** Fill the parent and give every key the same width. */
    fullWidth?: boolean;
    /** Draw the line that makes the keys read as one control. Off for tabs and lists. */
    outlined?: boolean;
};

// Keys are 24px inside the line, so a lined group stands 28px high.
const LINED_CLASS_NAME = cn(KEY_GROUP_LINE_CLASS_NAME, '*:h-6 *:data-[size=icon-sm]:w-6');

/** The layout that groups the `segment` buttons of one choice. */
export const DawKeySlot = ({ fullWidth = false, outlined = true, ...props }: DawKeySlotProps): ReactElement => (
    <div
        {...props}
        data-slot="key-slot"
        className={cn(
            'gap-0.5',
            fullWidth ? 'grid w-full auto-cols-fr grid-flow-col' : 'inline-flex w-fit max-w-full flex-wrap',
            outlined ? LINED_CLASS_NAME : undefined
        )}
    />
);
