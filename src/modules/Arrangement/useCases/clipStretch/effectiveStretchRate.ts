import { boundStretchRatio } from '#/utils/stretchRatioBound';

import { type Clip } from '../../models/Track';

/** The rate at which the scheduler and offline projector play the clip's source. */
export function effectiveStretchRate(stretchMode: Clip['stretchMode'], stretchRatio: number | undefined): number {
    return stretchMode !== undefined && stretchMode !== 'off' ? boundStretchRatio(stretchRatio ?? 1) : 1;
}
