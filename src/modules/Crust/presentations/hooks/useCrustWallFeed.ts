import { useEffect, useState } from 'react';

import { trackStore } from '#/modules/Arrangement/stores';

import { crustMeterStore, getCrustMeters, getCrustState } from '../../stores/crustStore';
import { createCrustWallFeed, type CrustWallFeed, toWallReading, WALL_ROW_MS } from '../helpers/crustWallFeed';

function isDeviceBypassed(deviceId: string): boolean {
    const tracks = trackStore.value?.tracks ?? [];
    return tracks.some((track) => track.devices.some((device) => device.id === deviceId && device.bypassed));
}

/**
 * Keeps one device's meter readings for as long as the panel is open, whichever view is shown, without
 * rendering React for any of them. A bypassed device meters nothing, so for as long as it is bypassed its wall
 * moves on empty and what the engine last reported is not taken as a reading.
 */
export function useCrustWallFeed(deviceId: string): CrustWallFeed {
    const [feed] = useState(() => createCrustWallFeed(getCrustMeters(deviceId)));

    useEffect(() => {
        let idleTimer: number | null = null;

        function recordNothing(): void {
            feed.idle(performance.now());
        }

        function followBypass(): void {
            const isBypassed = isDeviceBypassed(deviceId);
            if (isBypassed && idleTimer === null) {
                recordNothing();
                idleTimer = window.setInterval(recordNothing, WALL_ROW_MS);
            } else if (!isBypassed && idleTimer !== null) {
                window.clearInterval(idleTimer);
                idleTimer = null;
            }
        }

        feed.reset(getCrustMeters(deviceId));
        followBypass();
        const unsubscribeTracks = trackStore.subscribe(followBypass);

        // Every tick of this device replaces its slice. A slice already seen is another device's tick.
        let seen = crustMeterStore.value?.[deviceId];
        const unsubscribeMeters = crustMeterStore.subscribe((instances) => {
            const meters = instances?.[deviceId];
            if (meters === undefined || meters === seen) {
                return;
            }
            seen = meters;
            if (idleTimer === null) {
                feed.record(meters, toWallReading(meters, getCrustState(deviceId).patch), performance.now());
            }
        });

        return () => {
            unsubscribeTracks();
            unsubscribeMeters();
            if (idleTimer !== null) {
                window.clearInterval(idleTimer);
            }
        };
    }, [deviceId, feed]);

    return feed;
}
