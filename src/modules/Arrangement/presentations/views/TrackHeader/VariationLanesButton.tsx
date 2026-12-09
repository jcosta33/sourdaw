import { type ReactElement } from 'react';

import { Layers } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

type VariationLanesButtonProps = {
    trackName: string;
    pressed: boolean;
    onToggle: () => void;
    className: string;
};

export const VariationLanesButton = ({
    trackName,
    pressed,
    onToggle,
    className,
}: VariationLanesButtonProps): ReactElement => (
    <Tooltip>
        <TooltipTrigger asChild>
            <Button
                variant="bare"
                size="icon-xs"
                type="button"
                aria-label={`Variation lanes for ${trackName}`}
                aria-pressed={pressed}
                className={cn(
                    pressed ? 'bg-accent-gold/20 text-accent-gold' : 'text-muted-foreground hover:text-foreground',
                    className
                )}
                onClick={(event) => {
                    event.stopPropagation();
                    onToggle();
                }}
            >
                <Layers aria-hidden="true" />
            </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">Variation Lanes (Track Alternatives)</TooltipContent>
    </Tooltip>
);
