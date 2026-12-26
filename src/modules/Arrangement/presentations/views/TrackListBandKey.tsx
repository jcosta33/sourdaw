import { type ComponentProps, type ReactElement, type ReactNode } from 'react';

import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

type TrackListBandKeyProps = Omit<ComponentProps<typeof Button>, 'size'> & {
    tooltip: ReactNode;
};

/** A key of the track list's band. */
export const TrackListBandKey = ({
    tooltip,
    variant = 'default',
    className,
    ...props
}: TrackListBandKeyProps): ReactElement => (
    <Tooltip>
        {/* A menu trigger passes its state through here to the button, over the tooltip's own. */}
        <TooltipTrigger asChild>
            <Button
                type="button"
                variant={variant}
                size="icon-wide"
                // In the narrowest column the keys give up 10px each.
                className={cn('@max-[156px]/track-band:w-6', className)}
                {...props}
            />
        </TooltipTrigger>
        <TooltipContent side="top">{tooltip}</TooltipContent>
    </Tooltip>
);
