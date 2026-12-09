import { type FocusEvent, type PointerEvent, type ReactElement } from 'react';

import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

import {
    AUTOMATION_SUB_LANE_HEIGHT,
    getVariationLaneCount,
    getVariationLaneExtent,
    VARIATION_LANE_HEIGHT,
} from '../../models/TimelineTrackExtent';
import { type Track } from '../../models/Track';

import { TrackHeader } from './TrackHeader';

type TrackListRowProps = {
    track: Track;
    isSelected: boolean;
    isTabStop: boolean;
    isDragOver: boolean;
    automationLanes: readonly { id: string; parameterName: string }[] | undefined;
    onDragStart: () => void;
    onDragOver: () => void;
    onDrop: () => void;
    onDragEnd: () => void;
};

function handleNameFocus(event: FocusEvent<HTMLDivElement>): void {
    const name = event.currentTarget.querySelector('[data-track-name]');
    if (
        event.target !== event.currentTarget ||
        !event.currentTarget.matches(':focus-visible') ||
        name === null ||
        name.scrollWidth <= name.clientWidth
    ) {
        event.preventDefault();
    }
}

function handleNamePointerMove(event: PointerEvent<HTMLDivElement>): void {
    if (!(event.target instanceof Element && event.target.matches('[data-track-name]'))) {
        event.preventDefault();
    }
}

function TrackVariationRows({ track }: { track: Track }): ReactElement | null {
    if (getVariationLaneCount(track) === 0) {
        return null;
    }

    return (
        <div data-testid={`variation-lanes-${track.id}`} style={{ height: getVariationLaneExtent(track) }}>
            {track.alternatives.map((alternative) => (
                <div
                    key={alternative.id}
                    data-testid="variation-lane-row"
                    className="box-border flex items-center overflow-hidden border-t border-border/20 bg-surface-well/60 px-3 text-[10px] text-muted-foreground"
                    style={{ height: VARIATION_LANE_HEIGHT }}
                >
                    <span className="truncate">{alternative.name}</span>
                </div>
            ))}
        </div>
    );
}

export function TrackListRow({
    track,
    isSelected,
    isTabStop,
    isDragOver,
    automationLanes,
    onDragStart,
    onDragOver,
    onDrop,
    onDragEnd,
}: TrackListRowProps): ReactElement {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <div
                    role="row"
                    tabIndex={isTabStop ? 0 : -1}
                    aria-selected={isSelected}
                    draggable
                    onFocus={handleNameFocus}
                    onPointerMove={handleNamePointerMove}
                    onDragStart={(event) => {
                        event.dataTransfer.setData('text/plain', track.id);
                        event.dataTransfer.effectAllowed = 'move';
                        onDragStart();
                    }}
                    onDragOver={(event) => {
                        event.preventDefault();
                        event.dataTransfer.dropEffect = 'move';
                        onDragOver();
                    }}
                    onDrop={(event) => {
                        event.preventDefault();
                        onDrop();
                    }}
                    onDragEnd={onDragEnd}
                    data-track-id={track.id}
                    className={
                        isDragOver
                            ? 'border-t-2 border-ring outline-none focus-visible:ring-1 focus-visible:ring-border-focus/70'
                            : 'outline-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus/70'
                    }
                >
                    <TrackHeader track={track} isSelected={isSelected} />
                    <TrackVariationRows track={track} />
                    {automationLanes?.map((lane) => (
                        <div
                            key={lane.id}
                            role="gridcell"
                            data-testid="inline-automation-lane-row"
                            data-automation-lane-id={lane.id}
                            className="box-border flex items-center overflow-hidden border-t border-border/20 bg-surface-well px-3 text-[10px] text-muted-foreground"
                            style={{ height: AUTOMATION_SUB_LANE_HEIGHT }}
                        >
                            <span className="truncate">{lane.parameterName}</span>
                        </div>
                    ))}
                </div>
            </TooltipTrigger>
            <TooltipContent side="right" align="start" sideOffset={4} className="max-w-72 wrap-anywhere">
                <span className="block">{track.name}</span>
                <span className="block text-muted-foreground">Double-click to rename</span>
            </TooltipContent>
        </Tooltip>
    );
}
