import { type CSSProperties, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { UnlitTitleStrip } from '../Transport/UnlitTitleStrip';

import { getShelfTemplates } from './launchShared';
import { LaunchAllProjects, LaunchShelf } from './LaunchShelf';
import { LaunchStartPlate } from './LaunchStartPlate';
import { type LaunchFlow } from './useLaunchFlow';

// In two columns the pictures grow with the window, so that the gallery ends level with the foot of the start
// plate. The growth is the plates' height less everything on the shelf at its drawn size, shared among the rows of
// pictures. It counts the rows of the whole shelf, so that choosing a category moves and resizes no card.
const PICTURE_GROWTH_CLASS = cn(
    'min-[960px]:[container-type:size]',
    'min-[960px]:[--template-rows:var(--template-rows-of-four)]',
    'min-[1180px]:[--template-rows:var(--template-rows-of-five)]',
    'min-[960px]:[--picture-growth:max(0px,(100cqh_-_106px_-_var(--template-rows)_*_227px_-_var(--demo-rows)_*_251px)_/_(var(--template-rows)_+_var(--demo-rows)))]'
);

type PictureRows = CSSProperties &
    Record<'--template-rows-of-four' | '--template-rows-of-five' | '--demo-rows', number>;

const countPictureRows = (templates: LaunchFlow['templates']): PictureRows => {
    const shelf = getShelfTemplates(templates);
    const demos = shelf.filter((template) => template.category === 'demo').length;
    const starters = shelf.length - demos;

    return {
        '--template-rows-of-four': Math.ceil(starters / 4),
        '--template-rows-of-five': Math.ceil(starters / 5),
        '--demo-rows': Math.ceil(demos / 4),
    };
};

/**
 * Two plates. In a wide window they fill it and each scrolls by itself; in a narrow one they stack and the
 * page under the title strip scrolls.
 */
export const LaunchBoard = ({ flow }: { flow: LaunchFlow }): ReactElement => (
    <div className="flex h-full min-h-0 flex-col">
        <div data-testid="launch-scroller" className="min-h-0 flex-1 overflow-y-auto">
            <div
                data-testid="launch-board"
                style={countPictureRows(flow.templates)}
                className={cn(
                    'grid min-h-full grid-cols-[minmax(0,1fr)] gap-1.5 p-1.5',
                    'min-[960px]:h-full min-[960px]:min-h-[640px]',
                    'min-[960px]:grid-cols-[320px_minmax(0,1fr)] min-[960px]:grid-rows-[minmax(0,1fr)]',
                    PICTURE_GROWTH_CLASS
                )}
            >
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
