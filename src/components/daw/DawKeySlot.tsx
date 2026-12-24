import { type ComponentProps, type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';

type DawKeySlotProps = ClosedProps<ComponentProps<'div'>> & {
    /** Fill the parent and give every key the same width. */
    fullWidth?: boolean;
    /** `panel` rims the keys, and fills its parent so that the keys grow from their own widths. */
    size?: 'panel';
};

/** The layout that groups the `segment` buttons of one choice. It draws nothing of its own. */
export const DawKeySlot = ({ fullWidth = false, size, ...props }: DawKeySlotProps): ReactElement => {
    const fittedClassName = size === 'panel' ? 'flex flex-wrap *:flex-auto' : 'inline-flex w-fit max-w-full flex-wrap';

    return (
        <div
            {...props}
            data-slot="key-slot"
            className={cn(
                'gap-0.5',
                fullWidth ? 'grid w-full auto-cols-fr grid-flow-col' : fittedClassName,
                size === 'panel' && 'p-0.5'
            )}
        />
    );
};
