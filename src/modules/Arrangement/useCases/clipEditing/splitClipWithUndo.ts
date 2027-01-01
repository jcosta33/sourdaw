import { executeUserAppAction } from '#/modules/Command/useCases';

import { getTrackState } from '../../repositories/track/getTrackState';
import { resolveEligibleClipWriteTarget } from '../../stores/resolveEligibleClipWriteTarget';

export function splitClipWithUndo(clipId: string, splitBeat: number): void {
    if (!Number.isFinite(splitBeat)) {
        return;
    }

    const resolution = resolveEligibleClipWriteTarget({ clipId });
    if (resolution.status !== 'eligible') {
        return;
    }

    const state = getTrackState();
    const targetTrack = state?.tracks.find((track) => track.id === resolution.trackId);
    const origClip = targetTrack?.clips.find((context) => context.id === clipId);
    if (!origClip) {
        return;
    }

    void executeUserAppAction({ type: 'splitClip', payload: { clipId, beat: splitBeat } }, { source: 'manual' });
}
