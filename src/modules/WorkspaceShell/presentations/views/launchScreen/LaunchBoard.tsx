import { type ReactElement } from 'react';

import { UnlitTitleStrip } from '../Transport/UnlitTitleStrip';

import { LaunchAllProjects, LaunchShelf } from './LaunchShelf';
import { LaunchStartPlate } from './LaunchStartPlate';
import { type LaunchFlow } from './useLaunchFlow';

/**
 * Two plates. In a wide window they fill it and each scrolls by itself; in a narrow one they stack and the
 * page under the title strip scrolls.
 */
export const LaunchBoard = ({ flow }: { flow: LaunchFlow }): ReactElement => (
    <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="grid min-h-full grid-cols-[minmax(0,1fr)] gap-1.5 p-1.5 min-[960px]:h-full min-[960px]:min-h-[640px] min-[960px]:grid-cols-[320px_minmax(0,1fr)] min-[960px]:grid-rows-[minmax(0,1fr)]">
                <LaunchStartPlate flow={flow} />
                {flow.view === 'all-projects' ? <LaunchAllProjects flow={flow} /> : <LaunchShelf flow={flow} />}
            </div>
        </div>
        {/* Drawn above and placed after, so that the focus starts on New Project and not on a window button. */}
        <div className="order-first shrink-0 px-1.5">
            <UnlitTitleStrip />
        </div>
    </div>
);
