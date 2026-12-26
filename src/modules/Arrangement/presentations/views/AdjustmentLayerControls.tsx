import { type ReactElement, type ReactNode } from 'react';

import { Power, PowerOff, Settings2, X } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';
import { keepFocusOnPress } from '#/utils/UI/keepFocusOnPress';

/**
 * A hidden key takes no press, so the band under it can be used; it stays in the tab order.
 * The row is the group, and `group-has` does not include the row itself. Only a focused key counts
 * inside it: a focused region keeps the space the keys would take.
 */
const REVEALED_BY_KEY_FOCUS_CLASS = cn(
    'group-has-[[data-layer-controls]_:focus-visible]/layer:pointer-events-auto',
    'group-has-[[data-layer-controls]_:focus-visible]/layer:opacity-100'
);

/** A hovered or focused row reveals the keys only where no region stands under them: a region wins. */
const REVEALED_BY_ROW_CLASS = cn(
    'group-hover/layer:pointer-events-auto group-hover/layer:opacity-100',
    'group-focus-visible/layer:pointer-events-auto group-focus-visible/layer:opacity-100'
);

type LayerKeyProps = {
    label: string;
    /** Drawn at rest as a sign, which takes no press until the keys are revealed. */
    alwaysShown?: boolean;
    isCovered: boolean;
    className?: string;
    /** A key press reaches the button as a click that counts no presses. */
    onPress: (byKey: boolean) => void;
    children: ReactNode;
};

const LayerKey = ({
    label,
    alwaysShown = false,
    isCovered,
    className,
    onPress,
    children,
}: LayerKeyProps): ReactElement => (
    <Tooltip>
        <TooltipTrigger asChild>
            <Button
                variant="bare"
                size="bare"
                type="button"
                className={cn(
                    // The ring is drawn inside: the row clips at its edge and the next key would cover it.
                    'flex h-[18px] w-6 items-center justify-center bg-timeline-chord-chip text-text-secondary hover:text-text-primary focus-visible:ring-inset',
                    'pointer-events-none',
                    alwaysShown ? 'opacity-100' : 'opacity-0',
                    REVEALED_BY_KEY_FOCUS_CLASS,
                    isCovered ? null : REVEALED_BY_ROW_CLASS,
                    className
                )}
                aria-label={label}
                onMouseDown={keepFocusOnPress}
                onClick={(event) => {
                    event.stopPropagation();
                    onPress(event.detail === 0);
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
    /** A region reaches into the space the keys lie over. */
    isCovered: boolean;
    onToggleEnabled: () => void;
    onOpenAffectedTracks: () => void;
    onRemoveLayer: (byKey: boolean) => void;
};

/** Laid over the row's right end, so that they take no width from the bands. */
export const AdjustmentLayerControls = ({
    enabled,
    isCovered,
    onToggleEnabled,
    onOpenAffectedTracks,
    onRemoveLayer,
}: AdjustmentLayerControlsProps): ReactElement => (
    <div role="gridcell" data-layer-controls="" className="pointer-events-none absolute right-0 top-px z-10 flex">
        <LayerKey
            label={enabled ? 'Disable layer' : 'Enable layer'}
            isCovered={isCovered}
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
        <LayerKey label="Affected tracks" isCovered={isCovered} onPress={onOpenAffectedTracks}>
            <Settings2 className="size-3" aria-hidden="true" />
        </LayerKey>
        <LayerKey label="Remove layer" isCovered={isCovered} onPress={onRemoveLayer}>
            <X className="size-3" aria-hidden="true" />
        </LayerKey>
    </div>
);
