import { type ComponentProps, type ReactElement, type ReactNode } from 'react';

import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

type TrackListBandKeyProps = ComponentProps<typeof Button> & {
    tooltip: ReactNode;
};

/** A key of the track list's band: 9px either side of a 16px icon, 26px high. */
export const TrackListBandKey = ({
    tooltip,
    className,
    variant = 'transport',
    ...props
}: TrackListBandKeyProps): ReactElement => (
    <Tooltip>
        {/* A menu trigger passes its state through here to the button, over the tooltip's own. */}
        <TooltipTrigger asChild>
            <Button
                type="button"
                variant={variant}
                size="bare"
                className={cn('h-[26px] w-[34px] rounded-md p-0', className)}
                {...props}
            />
        </TooltipTrigger>
        <TooltipContent side="top">{tooltip}</TooltipContent>
    </Tooltip>
);
