import { useEffect, useState } from 'react';

import { trackStore } from '#/modules/Arrangement/stores';

import { type CrustMeterState, crustMeterStore, getCrustState, isCrustMeterReading } from '../../stores/crustStore';
import { createCrustWallFeed, type CrustWallFeed, toWallReading, WALL_ROW_MS } from '../helpers/crustWallFeed';

function isDeviceBypassed(deviceId: string): boolean {
    const tracks = trackStore.value?.tracks ?? [];
    return tracks.some((track) => track.devices.some((device) => device.id === deviceId && device.bypassed));
}

function readingOrNull(meters: CrustMeterState | undefined): CrustMeterState | null {
    return isCrustMeterReading(meters) ? meters : null;
}

/**
 * Keeps one device's meter readings for as long as the panel is open, whichever view is shown, without
 * rendering React for any of them. While the device is bypassed, or has no reading, its wall moves on empty and
 * no figure stands. What the engine last reported for a bypassed device is not taken as a reading.
 */
export function useCrustWallFeed(deviceId: string): CrustWallFeed {
    const [feed] = useState(() => createCrustWallFeed(readingOrNull(crustMeterStore.value?.[deviceId])));

    useEffect(() => {
        let idleTimer: number | null = null;
        // Every tick of this device replaces its slice. A slice already seen is another device's tick.
        let seen = crustMeterStore.value?.[deviceId];

        function recordNothing(): void {
            feed.idle(performance.now());
        }

        function followMetering(): void {
            const isIdle = isDeviceBypassed(deviceId) || !isCrustMeterReading(seen);
            if (isIdle && idleTimer === null) {
                recordNothing();
                idleTimer = window.setInterval(recordNothing, WALL_ROW_MS);
            } else if (!isIdle && idleTimer !== null) {
                window.clearInterval(idleTimer);
                idleTimer = null;
            }
        }

        feed.reset(readingOrNull(seen));
        followMetering();
        const unsubscribeTracks = trackStore.subscribe(followMetering);

        const unsubscribeMeters = crustMeterStore.subscribe((instances) => {
            const meters = instances?.[deviceId];
            if (meters === seen) {
                return;
            }
            seen = meters;
            followMetering();
            if (idleTimer === null && meters !== undefined) {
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
