import { type DragEvent, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react';

import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { isKeyboardEditableTarget } from '#/modules/CommandInterface/useCases';
import { cn } from '#/utils/Styles/cn';

import {
    AUTOMATION_SUB_LANE_HEIGHT,
    getVariationLaneCount,
    getVariationLaneExtent,
    VARIATION_LANE_HEIGHT,
} from '../../models/TimelineTrackExtent';
import { type Track } from '../../models/Track';
import { isFromOutsideElement } from '../helpers/isFromOutsideElement';

import { TrackHeader } from './TrackHeader';
import { openTrackMenu } from './TrackHeader/openTrackMenu';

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

/**
 * The row is the tab stop and the track menu sits inside it, so the browser's own keyboard menu press
 * never reaches that menu.
 */
function handleMenuKey(event: KeyboardEvent<HTMLDivElement>): void {
    const asksForMenu = event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);
    if (!asksForMenu || event.target !== event.currentTarget) {
        return;
    }

    const anchor = event.currentTarget.querySelector('[data-track-menu-anchor]');
    if (anchor) {
        event.preventDefault();
        openTrackMenu(anchor);
    }
}

/**
 * Left to the browser, a dropped file opens in place of the app. Anything else dragged over a text
 * field is the field's to take.
 */
function handleOutsideDrag(event: DragEvent<HTMLDivElement>): void {
    const target = event.target instanceof Element ? event.target : null;
    if (event.dataTransfer.types.includes('Files') || !isKeyboardEditableTarget(target)) {
        event.preventDefault();
    }
}

/** Name of one lane under a track, on the row's own sheet and lined up with the track's name. */
const SUB_ROW_CLASS =
    'box-border flex items-center overflow-hidden border-b border-recess-cut bg-surface-panel pl-[14px] pr-[9px] text-[11px] text-text-tertiary';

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
                    className={SUB_ROW_CLASS}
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
                    onKeyDown={handleMenuKey}
                    onPointerMove={handleNamePointerMove}
                    onDragStart={(event) => {
                        if (isFromOutsideElement(event)) {
                            return;
                        }
                        event.dataTransfer.setData('text/plain', track.id);
                        event.dataTransfer.effectAllowed = 'move';
                        onDragStart();
                    }}
                    onDragOver={(event) => {
                        if (isFromOutsideElement(event)) {
                            handleOutsideDrag(event);
                            return;
                        }
                        event.preventDefault();
                        event.dataTransfer.dropEffect = 'move';
                        onDragOver();
                    }}
                    onDrop={(event) => {
                        if (isFromOutsideElement(event)) {
                            handleOutsideDrag(event);
                            return;
                        }
                        event.preventDefault();
                        onDrop();
                    }}
                    onDragEnd={(event) => {
                        if (!isFromOutsideElement(event)) {
                            onDragEnd();
                        }
                    }}
                    data-track-id={track.id}
                    data-drop-target={isDragOver ? true : undefined}
                    // `main.css` outlines the focused row inside its ground.
                    className={cn('outline-none focus-visible:outline-none', isDragOver && 'border-t-2 border-ring')}
                >
                    <TrackHeader track={track} isSelected={isSelected} />
                    <TrackVariationRows track={track} />
                    {automationLanes?.map((lane) => (
                        <div
                            key={lane.id}
                            role="gridcell"
                            data-testid="inline-automation-lane-row"
                            data-automation-lane-id={lane.id}
                            className={SUB_ROW_CLASS}
                            style={{ height: AUTOMATION_SUB_LANE_HEIGHT }}
                        >
                            <span className="truncate">{lane.parameterName}</span>
                        </div>
                    ))}
                </div>
            </TooltipTrigger>
            <TooltipContent side="right" align="start">
                <span className="block">{track.name}</span>
                <span className="block text-muted-foreground">Double-click to rename</span>
            </TooltipContent>
        </Tooltip>
    );
}
