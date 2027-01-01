import { clearInvalidMidiOutputRoutes } from '#/utils/midiOutputRouting';
import { settleFreezingSnapshot } from '#/utils/settleFreezingSnapshot';

import { sanitizeTrackSnapshot } from '../stores/trackSnapshotDecode';
import { trackStore } from '../stores/trackStore';

import { captureFreezeStateSnapshot } from './freezeBounce/freezeStateSnapshot';

export function restoreTrackSnapshot(
    snapshot: unknown,
    options: { readonly settleInterruptedFreezes?: boolean } = {}
): void {
    const normalized_snapshot = sanitizeTrackSnapshot(snapshot);
    let tracks = normalized_snapshot.tracks;
    if (options.settleInterruptedFreezes) {
        tracks = tracks.map((track) => {
            if (track.freezeState.status !== 'freezing') {
                return track;
            }
            const { frozenBufferId: _frozenBufferId, ...base } = track;
            const settled = settleFreezingSnapshot(captureFreezeStateSnapshot(track));
            return { ...base, ...settled };
        });
    }
    tracks = clearInvalidMidiOutputRoutes(tracks);

    trackStore.set({
        tracks,
        selectedTrackId: normalized_snapshot.selectedTrackId,
    });
}
