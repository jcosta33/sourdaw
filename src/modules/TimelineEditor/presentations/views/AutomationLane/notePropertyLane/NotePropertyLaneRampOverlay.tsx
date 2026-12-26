import { type PointerEvent, type ReactElement } from 'react';

import { type RampHandleGeometry } from './notePropertyLaneModel';

const laneYPercent = (value: number): string => `${(1 - value / 127) * 100}%`;

type NotePropertyLaneRampOverlayProps = {
    ramp: RampHandleGeometry;
    onRampDrag: (side: 'left' | 'right', event: PointerEvent<HTMLDivElement>) => void;
};

export const NotePropertyLaneRampOverlay = ({ ramp, onRampDrag }: NotePropertyLaneRampOverlayProps): ReactElement => (
    <div className="pointer-events-none absolute inset-x-0 top-[2px] bottom-[2px]">
        <svg className="block h-full w-full overflow-visible">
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
            className="pointer-events-auto absolute w-3 h-3 bg-white border border-black rounded-full cursor-ns-resize transform -translate-x-1/2 -translate-y-1/2 shadow-sm z-10"
            style={{ left: ramp.leftX + 1, top: laneYPercent(ramp.leftVal), touchAction: 'none' }}
            onPointerDown={(event) => onRampDrag('left', event)}
        />
        <div
            className="pointer-events-auto absolute w-3 h-3 bg-white border border-black rounded-full cursor-ns-resize transform -translate-x-1/2 -translate-y-1/2 shadow-sm z-10"
            style={{ left: ramp.rightX + 1, top: laneYPercent(ramp.rightVal), touchAction: 'none' }}
            onPointerDown={(event) => onRampDrag('right', event)}
        />
    </div>
);
