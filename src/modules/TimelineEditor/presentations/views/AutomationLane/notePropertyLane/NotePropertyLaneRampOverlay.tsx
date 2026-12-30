import { type PointerEvent, type ReactElement } from 'react';

import { type RampHandleGeometry } from './notePropertyLaneModel';

const laneYPercent = (value: number): string => `${(1 - value / 127) * 100}%`;

/** A 12px press area: a 9px disk inside a 1.5px ring in the lane's colour. */
const HANDLE_CLASS =
    'pointer-events-auto absolute size-3 rounded-full border-[1.5px] border-[var(--color-piano-roll-lane)] bg-[var(--color-piano-roll-note-selected)] cursor-ns-resize transform -translate-x-1/2 -translate-y-1/2 z-10';

type NotePropertyLaneRampOverlayProps = {
    ramp: RampHandleGeometry;
    /** The free strip above the value scale, so that the percentages span the scale alone. */
    pad: number;
    onRampDrag: (side: 'left' | 'right', event: PointerEvent<HTMLDivElement>) => void;
};

export const NotePropertyLaneRampOverlay = ({
    ramp,
    pad,
    onRampDrag,
}: NotePropertyLaneRampOverlayProps): ReactElement => (
    <div className="pointer-events-none absolute inset-x-0 bottom-0" style={{ top: pad }}>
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
            style={{ left: ramp.leftX, top: laneYPercent(ramp.leftVal), touchAction: 'none' }}
            onPointerDown={(event) => onRampDrag('left', event)}
        />
        <div
            className={HANDLE_CLASS}
            style={{ left: ramp.rightX, top: laneYPercent(ramp.rightVal), touchAction: 'none' }}
            onPointerDown={(event) => onRampDrag('right', event)}
        />
    </div>
);
