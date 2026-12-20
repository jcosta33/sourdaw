import { readBeatAtSamples } from '#/modules/Transport/stores';

import { type RecordingMidiPlacement } from '../../stores/activeRecordingRef';

type PlacementTiming = Pick<
    RecordingMidiPlacement,
    'latencyAdjustedBeat' | 'originSeconds' | 'defaultTempo' | 'flatTimeline'
>;

/**
 * Beats the placement's tempo math covers over elapsed audio seconds: the
 * note-off path's conversion, shared with Stop sealing so one coordinate rule
 * serves every overdub admission end.
 */
export function recordingMidiPlacementBeatsFor(placement: PlacementTiming, elapsedSeconds: number): number {
    if (placement.flatTimeline) {
        return (elapsedSeconds * placement.defaultTempo) / 60;
    }
    return (
        readBeatAtSamples({ samples: placement.originSeconds + elapsedSeconds, sampleRate: 1 }) -
        placement.latencyAdjustedBeat
    );
}
