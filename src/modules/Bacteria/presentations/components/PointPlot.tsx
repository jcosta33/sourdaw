import { type ReactElement, type ReactNode } from 'react';

import { POINT_INSET_PX } from '../helpers/readScreenPointer';

/**
 * The part of a screen that points are placed in, far enough inside it that a point at the end of its range is
 * drawn whole. Its drawings may run past it; the screen cuts them at its own edge.
 */
export const PointPlot = ({ children }: { children: ReactNode }): ReactElement => (
    <div data-slot="point-plot" className="absolute" style={{ inset: POINT_INSET_PX }}>
        {children}
    </div>
);
