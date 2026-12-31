import { useEffect, useState } from 'react';

import { crustMeterStore, getCrustMeters, getCrustState } from '../../stores/crustStore';
import { createCrustWallFeed, type CrustWallFeed, toWallReading } from '../helpers/crustWallFeed';

/**
 * Keeps one device's meter readings for as long as the panel is open, whichever view is shown, without
 * rendering React for any of them.
 */
export function useCrustWallFeed(deviceId: string): CrustWallFeed {
    const [feed] = useState(() => createCrustWallFeed(getCrustMeters(deviceId)));

    useEffect(() => {
        feed.reset(getCrustMeters(deviceId));

        // Every tick of this device replaces its slice. A slice already seen is another device's tick.
        let seen = crustMeterStore.value?.[deviceId];
        return crustMeterStore.subscribe((instances) => {
            const meters = instances?.[deviceId];
            if (meters === undefined || meters === seen) {
                return;
            }
            seen = meters;
            feed.record(meters, toWallReading(meters, getCrustState(deviceId).patch), performance.now());
        });
    }, [deviceId, feed]);

    return feed;
}
