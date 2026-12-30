import { type MouseEvent, type ReactElement } from 'react';

import { type TensionHandle } from './rowGeometry';

type LaneTensionRingsProps = {
    tensionHandles: TensionHandle[];
    lineColor: string;
    activeBeat: number | null;
    onTensionMouseDown: (pointBeat: number, event: MouseEvent<SVGCircleElement>) => void;
};

export const LaneTensionRings = ({
    tensionHandles,
    lineColor,
    activeBeat,
    onTensionMouseDown,
}: LaneTensionRingsProps): ReactElement => (
    <>
        {tensionHandles.map((handle) => (
            <g key={handle.key} data-tension-handle="true">
                <circle
                    cx={handle.cx}
                    cy={handle.cy}
                    r={12}
                    fill="transparent"
                    className="cursor-ns-resize"
                    onMouseDown={(event) => onTensionMouseDown(handle.beat, event)}
                />
                <circle
                    cx={handle.cx}
                    cy={handle.cy}
                    r={activeBeat === handle.beat ? 4.2 : 3.2}
                    fill="var(--color-automation-lane)"
                    stroke={lineColor}
                    strokeWidth={1.2}
                    pointerEvents="none"
                />
            </g>
        ))}
    </>
);
