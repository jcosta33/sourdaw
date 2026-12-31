import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type CrustWallFeed } from '../helpers/crustWallFeed';

import { CrustLoudnessBars } from './CrustLoudnessBars';
import { CrustOutputMeter, CrustReadouts } from './CrustReadouts';
import { CrustWallPlot } from './CrustWallPlot';

/**
 * The limiter's one screen: the wall, the loudness bars under it and their readouts. The readouts stand beside
 * the bars where the screen is wide enough, and under them where it is not.
 */
export const CrustWallScreen = ({
    feed,
    ceilingDb,
    deltaListen,
    targetLufs,
}: {
    feed: CrustWallFeed;
    ceilingDb: number;
    deltaListen: boolean;
    targetLufs: number | null;
}): ReactElement => (
    <div
        role="group"
        aria-label="Output level over the last four seconds against the ceiling, with what was shaved off, and loudness against the target"
        className={cn(
            'daw-screen relative w-full overflow-hidden rounded-sm text-[11px] leading-[14px] font-medium tabular-nums text-screen-label',
            FORCED_EDGE_CLASS_NAME
        )}
    >
        <div className="relative h-[380px]">
            <CrustWallPlot feed={feed} ceilingDb={ceilingDb} deltaListen={deltaListen} />
            <CrustLoudnessBars feed={feed} targetLufs={targetLufs} />
        </div>
        <CrustReadouts feed={feed} targetLufs={targetLufs} ceilingDb={ceilingDb} />
        <CrustOutputMeter feed={feed} />
    </div>
);
