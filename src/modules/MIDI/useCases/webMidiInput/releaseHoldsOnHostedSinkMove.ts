import { inject } from '#/infra/di/inject';
import { trackStore } from '#/modules/Arrangement/stores';
import { releaseNativeLiveHolds, takesCarriedNativeNotes } from '#/modules/AudioEngine/useCases';

import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';

import { hostedSinkMoveState, type StructuralHostedSink } from './hostedSinkMoveState';
import { releaseLiveHoldsReportingFailure } from './releaseLiveHoldsReportingFailure';
import { resolveInstrumentTrack } from './resolveInstrumentTrack';
import { resolveStructuralHostedSink } from './resolveStructuralHostedSink';

import type { Track } from '#/modules/Arrangement/stores';

function isSameSink(left: StructuralHostedSink | null, right: StructuralHostedSink | null): boolean {
    return left?.trackId === right?.trackId && left?.deviceId === right?.deviceId;
}

function readTargetTracks(): { targetTrack: Track | undefined; instrumentTrack: Track | undefined } {
    const targetTrackId = getTargetTrackId();
    if (!targetTrackId) {
        return { targetTrack: undefined, instrumentTrack: undefined };
    }
    const state = trackStore.value;
    return {
        targetTrack: state?.tracks.find((track) => track.id === targetTrackId),
        instrumentTrack: resolveInstrumentTrack(state, targetTrackId)?.instrumentTrack,
    };
}

/**
 * Release what the player holds when live input stops reaching the hosted
 * instrument it reached: the target moved to another track, or a project edit
 * moved the sink (a device added ahead, removed or moved, the track deleted).
 *
 * Called after each of those changes. It compares the sink the project's
 * structure gives now with the one it last gave, ignoring whether a session
 * carries it, so a native Stop that parks the session releases nothing. A pad
 * child of the same parent keeps the parent's sink and releases nothing.
 */
export const releaseHoldsOnHostedSinkMove = inject({ releaseNativeLiveHolds, takesCarriedNativeNotes })(
        (deps) =>
        function releaseHoldsOnHostedSinkMove(): void {
            const { targetTrack, instrumentTrack } = readTargetTracks();
            const device = resolveStructuralHostedSink(instrumentTrack, deps, targetTrack);
            const current = instrumentTrack && device ? { trackId: instrumentTrack.id, deviceId: device.id } : null;
            const previous = hostedSinkMoveState.sink;
            hostedSinkMoveState.sink = current;
            if (previous === null || isSameSink(previous, current)) {
                return;
            }
            void releaseLiveHoldsReportingFailure(deps, {});
        }
);
