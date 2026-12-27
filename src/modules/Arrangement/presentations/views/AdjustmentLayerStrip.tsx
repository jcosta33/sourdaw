import { type ReactElement, useRef } from 'react';

import { StatusAnnouncement } from '#/components/daw/StatusAnnouncement';
import { useStore } from '#/infra/store/useStore';

import { adjustmentLayerStore, type AdjustmentLayerState } from '../../stores/adjustmentLayer';

import { AdjustmentLayerRows } from './AdjustmentLayerRows';
import { useAdjustmentLayerFocus } from './useAdjustmentLayerFocus';

export { DEFAULT_FULL_RANGE_REGION, EMPTY_RANGE_SENTINEL } from './adjustmentLayerBands';
export { getAdjustmentLayerStripHeight } from './adjustmentLayerStripMetrics';

type AdjustmentLayerStripProps = {
    pixelsPerBeat: number;
    scrollX: number;
    /** Where focus goes when the last layer, which held it, takes the strip with it. */
    focusAfterCollapse?: () => void;
};

const defaultState: AdjustmentLayerState = { layers: [] };

export const AdjustmentLayerStrip = ({ focusAfterCollapse, ...view }: AdjustmentLayerStripProps): ReactElement => {
    const { layers } = useStore(adjustmentLayerStore, defaultState);
    const menuRef = useRef<HTMLDivElement>(null);
    // Out here, since the focus has to be passed on as the last layer takes the strip with it.
    const focus = useAdjustmentLayerFocus({ layers, menuRef, focusAfterCollapse });
    return (
        <>
            {layers.length > 0 ? <AdjustmentLayerRows {...view} focus={focus} menuRef={menuRef} /> : null}
            <StatusAnnouncement announcement={focus.announcement} />
        </>
    );
};
