import { type ReactElement } from 'react';

import { LANE_HEIGHT } from '../../../helpers/automationViewHelpers';

export type LiftedLabel = { x: number; y: number; text: string };

type LaneLiftedLabelProps = LiftedLabel & { laneWidth: number };

/** Space between the point's centre and the label's near edge. */
const POINT_GAP = 11;

export const LaneLiftedLabel = ({ x, y, text, laneWidth }: LaneLiftedLabelProps): ReactElement | null => {
    if (y < 0 || y > LANE_HEIGHT) {
        return null;
    }
    // A point dragged past either edge keeps its label in view, and the lane never scrolls sideways.
    const anchorX = Math.min(Math.max(x, 0), laneWidth);
    const estimatedWidth = text.length * 6.2 + 14;
    const fitsLeft = anchorX - POINT_GAP - estimatedWidth >= 0;
    let left = anchorX - POINT_GAP;
    let transform = 'translate(-100%, -50%)';
    if (!fitsLeft) {
        left = anchorX + POINT_GAP;
        transform = 'translate(0, -50%)';
    }

    return (
        <div
            data-point-value-label="lifted"
            data-side={fitsLeft ? 'left' : 'right'}
            className="pointer-events-none absolute z-20 flex h-5 items-center whitespace-nowrap rounded-[3px] border border-[var(--color-automation-label-edge)] bg-[var(--color-automation-label)] px-[7px] text-caption leading-4 text-[var(--color-text-primary)] shadow-[var(--shadow-automation-label)]"
            style={{ left, top: y, transform }}
        >
            {text}
        </div>
    );
};
