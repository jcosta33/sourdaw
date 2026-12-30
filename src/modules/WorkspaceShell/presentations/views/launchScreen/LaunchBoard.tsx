import { type ReactElement } from 'react';

import { LaunchAllProjects, LaunchShelf } from './LaunchShelf';
import { LaunchStartPlate } from './LaunchStartPlate';
import { type LaunchFlow } from './useLaunchFlow';

/**
 * Two plates over the bottom strip. In a wide window the plates fill it and each scrolls by itself; in a
 * narrow one they stack and the page scrolls.
 */
export const LaunchBoard = ({ flow }: { flow: LaunchFlow }): ReactElement => (
    <div className="flex min-h-full flex-col gap-1.5 px-1.5 pt-1.5 min-[960px]:h-full min-[960px]:min-h-[640px]">
        <div className="grid flex-1 grid-cols-[minmax(0,1fr)] gap-1.5 min-[960px]:min-h-0 min-[960px]:grid-cols-[320px_minmax(0,1fr)] min-[960px]:grid-rows-[minmax(0,1fr)]">
            <LaunchStartPlate flow={flow} />
            {flow.view === 'all-projects' ? <LaunchAllProjects flow={flow} /> : <LaunchShelf flow={flow} />}
        </div>
        <p className="flex h-[26px] shrink-0 items-center px-5 pb-0.5 text-[11px] leading-[15px] text-text-tertiary">
            Sourdaw Studio · Time to cook
        </p>
    </div>
);
