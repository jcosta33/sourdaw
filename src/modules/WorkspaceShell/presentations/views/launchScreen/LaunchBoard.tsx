import { type ReactElement } from 'react';

import { LaunchAllProjects, LaunchShelf } from './LaunchShelf';
import { LaunchStartPlate } from './LaunchStartPlate';
import { type LaunchFlow } from './useLaunchFlow';

/**
 * Two plates. In a wide window they fill it and each scrolls by itself; in a narrow one they stack and the
 * page scrolls.
 */
export const LaunchBoard = ({ flow }: { flow: LaunchFlow }): ReactElement => (
    <div className="grid min-h-full grid-cols-[minmax(0,1fr)] gap-1.5 p-1.5 min-[960px]:h-full min-[960px]:min-h-[640px] min-[960px]:grid-cols-[320px_minmax(0,1fr)] min-[960px]:grid-rows-[minmax(0,1fr)]">
        <LaunchStartPlate flow={flow} />
        {flow.view === 'all-projects' ? <LaunchAllProjects flow={flow} /> : <LaunchShelf flow={flow} />}
    </div>
);
