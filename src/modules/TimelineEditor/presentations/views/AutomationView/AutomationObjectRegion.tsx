import { type ReactElement } from 'react';

import { Link2 } from 'lucide-react';

import { type AutomationObject } from '../../../models/AutomationViewTypes';
import { LANE_HEIGHT } from '../../helpers/automationViewHelpers';

type AutomationObjectRegionProps = {
    object: AutomationObject;
    x: number;
    width: number;
    lineColor: string;
};

export const AutomationObjectRegion = ({ object, x, width, lineColor }: AutomationObjectRegionProps): ReactElement => {
    // The name starts after the link icon where the object has one.
    const labelOffset = object.poolId ? 19 : 4;

    return (
        <g>
            <rect
                x={x}
                y={2}
                width={width}
                height={LANE_HEIGHT - 4}
                rx={4}
                fill={lineColor}
                fillOpacity={8 / 255}
                stroke={lineColor}
                strokeWidth={1}
                strokeDasharray={object.loopLength ? '6 3' : undefined}
            />
            {object.poolId ? (
                <Link2
                    role="img"
                    aria-label="Linked object"
                    x={x + 4}
                    y={5}
                    width={12}
                    height={12}
                    className="pointer-events-none text-[var(--color-text-secondary)]"
                />
            ) : null}
            <text
                x={x + labelOffset}
                y={15}
                className="pointer-events-none fill-[var(--color-text-secondary)] text-caption"
            >
                {object.name}
            </text>
        </g>
    );
};
