import { type ReactElement } from 'react';

import { type KeyedPoint, type LaneGeometry, POINT_HIT_RADIUS } from './rowGeometry';
import { type AutomationLanePointHandlers } from './useAutomationLaneInteractions';

type LanePointsProps = {
    visiblePoints: KeyedPoint[];
    geometry: LaneGeometry;
    lineColor: string;
    dragPointBeat: number | null;
    hoveredBeat: number | null;
    selectedPoints: number[];
    handlers: AutomationLanePointHandlers;
};

export const LanePoints = ({
    visiblePoints,
    geometry,
    lineColor,
    dragPointBeat,
    hoveredBeat,
    selectedPoints,
    handlers,
}: LanePointsProps): ReactElement => {
    const selectedSet = new Set(selectedPoints);
    return (
        <>
            {visiblePoints.map(({ key, point }) => {
                const cx = geometry.beatToX(point.beat);
                const cy = geometry.valueToY(point.value);
                const isChosen = selectedSet.has(point.beat);
                const isRaised = isChosen || dragPointBeat === point.beat || hoveredBeat === point.beat;
                return (
                    <g key={key} data-auto-point="true">
                        <circle
                            cx={cx}
                            cy={cy}
                            r={POINT_HIT_RADIUS}
                            fill="transparent"
                            className="cursor-grab"
                            onMouseDown={(event) => handlers.onPointMouseDown(point, event)}
                            onDoubleClick={(event) => handlers.onPointDoubleClick(point.beat, event)}
                            onContextMenu={(event) => handlers.onPointContextMenu(point.beat, event)}
                            onMouseEnter={() => handlers.onPointMouseEnter(point)}
                            onMouseLeave={handlers.onPointMouseLeave}
                        />
                        <circle
                            cx={cx}
                            cy={cy}
                            r={isRaised ? 5.5 : 4.5}
                            fill={isChosen ? 'var(--color-automation-point-chosen)' : lineColor}
                            stroke="var(--color-automation-lane)"
                            strokeWidth={1.5}
                            pointerEvents="none"
                        />
                        {isChosen ? (
                            <circle
                                cx={cx}
                                cy={cy}
                                r={7}
                                fill="none"
                                stroke="var(--color-automation-point-chosen)"
                                strokeWidth={1.25}
                                pointerEvents="none"
                                data-chosen-ring="true"
                            />
                        ) : null}
                    </g>
                );
            })}
        </>
    );
};
