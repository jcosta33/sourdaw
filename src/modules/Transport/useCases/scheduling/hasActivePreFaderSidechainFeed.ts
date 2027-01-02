import { type Device, type Track } from '#/modules/Arrangement/stores';
import { sidechainStore } from '#/modules/Routing/stores';

type SidechainTrackTarget = Pick<Track, 'id' | 'disabled'> & {
    readonly devices?: readonly Pick<Device, 'id' | 'bypassed'>[];
};

function hasLiveTargetDevice(track: SidechainTrackTarget | undefined, targetDeviceId: string): boolean {
    if (!track || track.disabled) {
        return false;
    }
    return (track.devices ?? []).some((device) => device.id === targetDeviceId && !device.bypassed);
}

/**
 * Returns source track IDs that currently feed an enabled target track's non-bypassed
 * sidechain device via a `pre-fader` route. A muted track in this set must still be
 * scheduled into its strip so `preFaderTap` drives the detector while `postFaderGain`
 * holds direct audio silent.
 */
export function collectPreFaderSidechainSourceIds(tracks: readonly SidechainTrackTarget[]): ReadonlySet<string> {
    const routes = sidechainStore.value?.routes;
    if (!routes || routes.length === 0) {
        return new Set();
    }
    const tracksById = new Map(tracks.map((track) => [track.id, track]));
    const sourceIds = new Set<string>();
    for (const route of routes) {
        if (route.tap !== 'pre-fader') {
            continue;
        }
        const targetTrack = tracksById.get(route.targetTrackId);
        if (hasLiveTargetDevice(targetTrack, route.targetDeviceId)) {
            sourceIds.add(route.sourceTrackId);
        }
    }
    return sourceIds;
}
