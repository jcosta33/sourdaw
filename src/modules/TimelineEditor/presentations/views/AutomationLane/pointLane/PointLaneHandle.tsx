import { type MouseEvent, type PointerEvent, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { holdHandleInside } from '../notePropertyLane/notePropertyLaneModel';

/** Half the 10px press area. */
const HANDLE_HALF = 5;

type PointLaneHandleProps = {
    /** Marks the element so that a click on it adds no second point. */
    kind: 'cc' | 'pb';
    /** Where the point's value and beat sit; the handle is held inside the lane around it. */
    x: number;
    y: number;
    laneWidth: number;
    laneHeight: number;
    color: string;
    isDragging: boolean;
    title: string;
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
    onDoubleClick: (event: MouseEvent<HTMLDivElement>) => void;
};

/** A 7px point inside a 10px press area. */
export const PointLaneHandle = ({
    kind,
    x,
    y,
    laneWidth,
    laneHeight,
    color,
    isDragging,
    title,
    onPointerDown,
    onDoubleClick,
}: PointLaneHandleProps): ReactElement => (
    <div
        data-cc-point={kind === 'cc' ? 'true' : undefined}
        data-pb-point={kind === 'pb' ? 'true' : undefined}
        className={cn(
            'absolute size-2.5 -translate-x-1/2 -translate-y-1/2',
            isDragging ? 'cursor-grabbing' : 'cursor-grab'
        )}
        style={{
            left: holdHandleInside(x, HANDLE_HALF, laneWidth),
            top: holdHandleInside(y, HANDLE_HALF, laneHeight),
            touchAction: 'none',
        }}
        title={title}
        onPointerDown={onPointerDown}
        onDoubleClick={onDoubleClick}
    >
        <span className="pointer-events-none absolute inset-[1.5px] rounded-full" style={{ backgroundColor: color }} />
    </div>
);
