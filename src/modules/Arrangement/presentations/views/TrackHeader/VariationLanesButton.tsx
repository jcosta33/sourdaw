import { type ReactElement } from 'react';

import { Layers } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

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
                className="size-5 bg-accent-gold/20 text-accent-gold"
                onClick={(event) => {
                    event.stopPropagation();
                    onHide();
                }}
            >
                <Layers aria-hidden="true" />
            </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">Variation Lanes (Track Alternatives)</TooltipContent>
    </Tooltip>
);
