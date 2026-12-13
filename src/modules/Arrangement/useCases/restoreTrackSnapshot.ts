import { settleFreezingSnapshot } from '#/utils/settleFreezingSnapshot';

import { sanitizeTrackSnapshot, trackStore } from '../stores/trackStore';

export function restoreTrackSnapshot(
    snapshot: unknown,
    options: { readonly settleInterruptedFreezes?: boolean } = {}
): void {
    const normalized_snapshot = sanitizeTrackSnapshot(snapshot);
    const tracks = options.settleInterruptedFreezes
        ? normalized_snapshot.tracks.map((track) => {
              if (track.freezeState.status !== 'freezing') {
                  return track;
              }
              const { frozenBufferId, ...base } = track;
              const settled = settleFreezingSnapshot({
                  frozen: track.frozen,
                  ...(frozenBufferId === undefined ? {} : { frozenBufferId }),
                  freezeState: track.freezeState,
              });
              return { ...base, ...settled };
          })
        : normalized_snapshot.tracks;

    trackStore.set({
        tracks,
        selectedTrackId: normalized_snapshot.selectedTrackId,
    });
}
