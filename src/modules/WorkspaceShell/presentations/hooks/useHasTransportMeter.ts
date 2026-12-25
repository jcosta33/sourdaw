import { useSyncExternalStore } from 'react';

/** From this window width the output meter sits in the transport bar, below it in the status bar. */
// The drawn 1296 returns when the clips key leaves the bar.
const TRANSPORT_METER_MIN_WIDTH = 1320;

function subscribeToWindowResize(onResize: () => void): () => void {
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
}

function readHasTransportMeter(): boolean {
    return window.innerWidth >= TRANSPORT_METER_MIN_WIDTH;
}

/** The transport bar and the status bar both ask this, so exactly one of them mounts the meter. */
export function useHasTransportMeter(): boolean {
    return useSyncExternalStore(subscribeToWindowResize, readHasTransportMeter);
}
