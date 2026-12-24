import { type ReactElement, type ReactNode } from 'react';

import { Power, PowerOff, Settings2, X } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

/**
 * A hidden key takes no press, so the band under it can be used; it stays in the tab order.
 * The row is the group, and `group-has` does not include the row itself.
 */
const REVEALED_BY_ROW_CLASS = cn(
    'pointer-events-none opacity-0',
    'group-hover/layer:pointer-events-auto group-hover/layer:opacity-100',
    'group-focus-visible/layer:pointer-events-auto group-focus-visible/layer:opacity-100',
    'group-has-[:focus-visible]/layer:pointer-events-auto group-has-[:focus-visible]/layer:opacity-100',
    '[@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100'
);

type LayerKeyProps = {
    label: string;
    alwaysShown?: boolean;
    className?: string;
    onPress: () => void;
    children: ReactNode;
};

const LayerKey = ({ label, alwaysShown = false, className, onPress, children }: LayerKeyProps): ReactElement => (
    <Tooltip>
        <TooltipTrigger asChild>
            <Button
                variant="bare"
                size="bare"
                type="button"
                className={cn(
                    // The ring is drawn inside: the row clips at its edge and the next key would cover it.
                    'flex h-[18px] w-6 items-center justify-center bg-timeline-chord-chip text-text-secondary hover:text-text-primary focus-visible:ring-inset',
                    alwaysShown ? 'pointer-events-auto' : REVEALED_BY_ROW_CLASS,
                    className
                )}
                aria-label={label}
                onClick={(event) => {
                    event.stopPropagation();
                    onPress();
                }}
            >
                {children}
            </Button>
        </TooltipTrigger>
        <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
);

type AdjustmentLayerControlsProps = {
    enabled: boolean;
    onToggleEnabled: () => void;
    onOpenAffectedTracks: () => void;
    onRemoveLayer: () => void;
};

/** Laid over the row's right end, so that they take no width from the bands. */
export const AdjustmentLayerControls = ({
    enabled,
    onToggleEnabled,
    onOpenAffectedTracks,
    onRemoveLayer,
}: AdjustmentLayerControlsProps): ReactElement => (
    <div role="gridcell" data-layer-controls="" className="pointer-events-none absolute right-0 top-px z-10 flex">
        <LayerKey
            label={enabled ? 'Disable layer' : 'Enable layer'}
            // A layer that is off says so at rest.
            alwaysShown={!enabled}
            className={enabled ? 'text-lit' : 'text-text-tertiary'}
            onPress={onToggleEnabled}
        >
            {enabled ? (
                <Power className="size-3" aria-hidden="true" />
            ) : (
                <PowerOff className="size-3" aria-hidden="true" />
            )}
        </LayerKey>
        <LayerKey label="Affected tracks" onPress={onOpenAffectedTracks}>
            <Settings2 className="size-3" aria-hidden="true" />
        </LayerKey>
        <LayerKey label="Remove layer" onPress={onRemoveLayer}>
            <X className="size-3" aria-hidden="true" />
        </LayerKey>
    </div>
);
