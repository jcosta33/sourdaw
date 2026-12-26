import { type PointerEvent, type ReactElement } from 'react';

import { type RampHandleGeometry } from './notePropertyLaneModel';

const laneYPercent = (val: number): string => `calc(2px + ${1 - val / 127} * (100% - 4px))`;

type NotePropertyLaneRampOverlayProps = {
    ramp: RampHandleGeometry;
    onRampDrag: (side: 'left' | 'right', event: PointerEvent<HTMLDivElement>) => void;
};

export const NotePropertyLaneRampOverlay = ({ ramp, onRampDrag }: NotePropertyLaneRampOverlayProps): ReactElement => (
    <>
        <svg className="absolute inset-0 pointer-events-none w-full h-full overflow-visible">
            <line
                x1={ramp.leftX + 1}
                y1={laneYPercent(ramp.leftVal)}
                x2={ramp.rightX + 1}
                y2={laneYPercent(ramp.rightVal)}
                stroke="rgba(255, 255, 255, 0.4)"
                strokeWidth="1.5"
                strokeDasharray="4 4"
            />
        </svg>
        <div
            className="absolute w-3 h-3 bg-white border border-black rounded-full cursor-ns-resize transform -translate-x-1/2 -translate-y-1/2 shadow-sm z-10"
            style={{ left: ramp.leftX + 1, top: laneYPercent(ramp.leftVal), touchAction: 'none' }}
            onPointerDown={(event) => onRampDrag('left', event)}
        />
        <div
            className="absolute w-3 h-3 bg-white border border-black rounded-full cursor-ns-resize transform -translate-x-1/2 -translate-y-1/2 shadow-sm z-10"
            style={{ left: ramp.rightX + 1, top: laneYPercent(ramp.rightVal), touchAction: 'none' }}
            onPointerDown={(event) => onRampDrag('right', event)}
        />
    </>
);
