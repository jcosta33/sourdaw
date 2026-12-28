import { type ReactElement } from 'react';

import { Layers } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

import { focusTrackRow } from './openTrackMenu';

type VariationLanesButtonProps = {
    trackName: string;
    onHide: () => void;
};

/** Drawn while a track's lanes are shown; the track menu shows them again. */
export const VariationLanesButton = ({ trackName, onHide }: VariationLanesButtonProps): ReactElement => (
    <Tooltip>
        <TooltipTrigger asChild>
            <Button
                variant="bare"
                size="icon-xs"
                type="button"
                aria-label={`Variation lanes for ${trackName}`}
                aria-pressed
                className="size-5"
                onClick={(event) => {
                    event.stopPropagation();
                    // Hiding the lanes removes this key.
                    focusTrackRow(event.currentTarget);
                    onHide();
                }}
            >
                <Layers aria-hidden="true" />
            </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">Variation Lanes (Track Alternatives)</TooltipContent>
    </Tooltip>
);
