import { type PointerEvent, type ReactElement } from 'react';

import {
    type RampHandleGeometry,
    RAMP_HANDLE_HALF,
    holdHandleInside,
    isRampHandleHeld,
    lanePadForHeight,
} from './notePropertyLaneModel';

const laneYPercent = (value: number): string => `${(1 - value / 127) * 100}%`;

/** The scale's top needs no holding: the free strip above it is at least half a handle. */
const handleTop = (value: number, laneHeight: number): string => {
    if (isRampHandleHeld(value, laneHeight)) {
        return `calc(100% - ${RAMP_HANDLE_HALF}px)`;
    }
    return laneYPercent(value);
};

/** A 12px press area: a 9px disk inside a 1.5px ring in the lane's colour. */
const HANDLE_CLASS =
    'pointer-events-auto absolute size-3 rounded-full border-[1.5px] border-[var(--color-piano-roll-lane)] bg-[var(--color-piano-roll-note-selected)] cursor-ns-resize transform -translate-x-1/2 -translate-y-1/2 z-10';

type NotePropertyLaneRampOverlayProps = {
    ramp: RampHandleGeometry;
    laneWidth: number;
    laneHeight: number;
    onRampDrag: (side: 'left' | 'right', event: PointerEvent<HTMLDivElement>) => void;
};

export const NotePropertyLaneRampOverlay = ({
    ramp,
    laneWidth,
    laneHeight,
    onRampDrag,
}: NotePropertyLaneRampOverlayProps): ReactElement => (
    // Starts below the free strip, so that the percentages span the value scale alone.
    <div className="pointer-events-none absolute inset-x-0 bottom-0" style={{ top: lanePadForHeight(laneHeight) }}>
        <svg className="block h-full w-full overflow-visible">
            <line
                x1={ramp.leftX}
                y1={laneYPercent(ramp.leftVal)}
                x2={ramp.rightX}
                y2={laneYPercent(ramp.rightVal)}
                stroke="var(--color-piano-roll-beat-number)"
                strokeWidth="1"
                strokeDasharray="4 4"
            />
        </svg>
        <div
            className={HANDLE_CLASS}
            style={{
                left: holdHandleInside(ramp.leftX, RAMP_HANDLE_HALF, laneWidth),
                top: handleTop(ramp.leftVal, laneHeight),
                touchAction: 'none',
            }}
            onPointerDown={(event) => onRampDrag('left', event)}
        />
        <div
            className={HANDLE_CLASS}
            style={{
                left: holdHandleInside(ramp.rightX, RAMP_HANDLE_HALF, laneWidth),
                top: handleTop(ramp.rightVal, laneHeight),
                touchAction: 'none',
            }}
            onPointerDown={(event) => onRampDrag('right', event)}
        />
    </div>
);
