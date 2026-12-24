import { type ComponentProps, type ReactElement, type ReactNode } from 'react';

import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

type TrackListBandKeyProps = ComponentProps<typeof Button> & {
    tooltip: ReactNode;
};

/** A key of the track list's band. */
export const TrackListBandKey = ({ tooltip, variant = 'transport', ...props }: TrackListBandKeyProps): ReactElement => (
    <Tooltip>
        {/* A menu trigger passes its state through here to the button, over the tooltip's own. */}
        <TooltipTrigger asChild>
            {/* The band is as short as the ruler alone while there is no section or chord row. */}
            <Button type="button" variant={variant} size="icon-wide" className="max-h-full" {...props} />
        </TooltipTrigger>
        <TooltipContent side="top">{tooltip}</TooltipContent>
    </Tooltip>
);
