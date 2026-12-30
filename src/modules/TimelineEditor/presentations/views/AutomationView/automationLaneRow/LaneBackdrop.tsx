import { type ReactElement } from 'react';

import { TimelineLaneGrid } from '#/modules/Arrangement/presentations/views';

import { LANE_HEIGHT } from '../../../helpers/automationViewHelpers';

import { type LaneGeometry } from './rowGeometry';

type LaneBackdropProps = {
    containerWidth: number;
    geometry: LaneGeometry;
};

const QUARTERS = [0.25, 0.5, 0.75];

export const LaneBackdrop = ({ containerWidth, geometry }: LaneBackdropProps): ReactElement => {
    const { vMin, vMax, valueToY } = geometry;
    return (
        <>
            <TimelineLaneGrid
                viewportStartBeat={geometry.viewportStartBeat}
                pixelsPerBeat={geometry.pixelsPerBeat}
                width={containerWidth}
                height={LANE_HEIGHT}
                strongInk="var(--color-automation-grid-strong)"
                quietInk="var(--color-automation-grid)"
            />
            <g shapeRendering="crispEdges" pointerEvents="none">
                {QUARTERS.map((quarter) => (
                    <rect
                        key={quarter}
                        x={0}
                        y={Math.round(valueToY(vMin + quarter * (vMax - vMin)))}
                        width={containerWidth}
                        height={1}
                        fill="var(--color-automation-grid)"
                    />
                ))}
                {geometry.showZeroLine ? (
                    <rect
                        data-zero-line="true"
                        x={0}
                        y={Math.round(valueToY(0))}
                        width={containerWidth}
                        height={1}
                        fill="var(--color-automation-zero)"
                    />
                ) : null}
            </g>
        </>
    );
};
