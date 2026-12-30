import { type ReactElement } from 'react';

import { useStore } from '#/infra/store/useStore';
import { type TimeSignatureMapStoreState, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';

import { getTimelineGridLines, gridLineLeft, gridLinePixels } from '../renderers/timelineGrid';

type TimelineLaneGridProps = {
    viewportStartBeat: number;
    pixelsPerBeat: number;
    width: number;
    height: number;
    strongInk: string;
    quietInk: string;
};

const EMPTY_METER_MAP: TimeSignatureMapStoreState = { changes: [] };

/** The arrangement's bar and beat lines, for an SVG lane drawn beside the timeline. */
export const TimelineLaneGrid = ({
    viewportStartBeat,
    pixelsPerBeat,
    width,
    height,
    strongInk,
    quietInk,
}: TimelineLaneGridProps): ReactElement => {
    // The lines are read from the meter stores, which are not inputs the compiler can see.
    'use no memo';
    useStore(timeSignatureMapStore, EMPTY_METER_MAP);
    useStore(transportStore, defaultTransportState);
    const lines = getTimelineGridLines(viewportStartBeat, viewportStartBeat + width / pixelsPerBeat, pixelsPerBeat);
    // Snapped to device pixels as the timeline's own lines are, so the two stay aligned.
    const dpr = window.devicePixelRatio || 1;
    const lineWidth = gridLinePixels(dpr) / dpr;

    return (
        <g shapeRendering="crispEdges" pointerEvents="none">
            {lines.map((line) => (
                <rect
                    key={line.beat}
                    data-grid-beat={line.beat}
                    x={gridLineLeft(line.beat, { viewportStartBeat, pixelsPerBeat }, dpr) / dpr}
                    y={0}
                    width={lineWidth}
                    height={height}
                    fill={line.strong ? strongInk : quietInk}
                />
            ))}
        </g>
    );
};
