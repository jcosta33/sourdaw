import { type ComponentProps, type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';

type DawKeySlotProps = ClosedProps<ComponentProps<'div'>> & {
    /** Fill the parent and give every key the same width. */
    fullWidth?: boolean;
};

/** The inlay that holds the `segment` buttons of one choice. */
export const DawKeySlot = ({ fullWidth = false, ...props }: DawKeySlotProps): ReactElement => (
    <div
        {...props}
        className={cn(
            'daw-inset-surface gap-0.5 rounded-sm p-0.5',
            fullWidth ? 'grid w-full auto-cols-fr grid-flow-col' : 'inline-flex w-fit max-w-full flex-wrap'
        )}
    />
);
