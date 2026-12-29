import { type TrackState } from '../../repositories/track/getTrackState';
import { type MarkerStoreState } from '../../stores/markerStore';

export type PreparedLocalState = {
    capturedTrackState: TrackState;
    capturedTrackSnapshot: unknown;
    replacementTrackState: TrackState;
    replacementTrackSnapshot: unknown;
    capturedMarkerState: MarkerStoreState | null;
    capturedMarkerSnapshot: unknown;
    replacementMarkerState: MarkerStoreState | null;
    replacementMarkerSnapshot: unknown;
    trackHasChanges: boolean;
    markerHasChanges: boolean;
};
