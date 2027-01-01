import { createStore } from '#/infra/store/createStore';

export type PunchRegion = {
    id: string;
    trackId: string;
    punchInBeat: number;
    punchOutBeat: number;
    /** The source recording clip ID (full background capture) */
    sourceClipId: string;
    preRollBeats: number;
    postRollBeats: number;
    committed: boolean;
    crossfadeBeats: number;
};

export type BackgroundCapture = {
    id: string;
    trackId: string;
    startBeat: number;
    /** Current end beat (grows as recording continues) */
    endBeat: number;
    recording: boolean;
    /** Associated punch regions carved from this capture */
    punchRegions: PunchRegion[];
};

export type PunchRecordingState = {
    /** Active background captures per track */
    captures: BackgroundCapture[];
    /** Default pre-roll duration in beats */
    defaultPreRoll: number;
    /** Default post-roll duration in beats */
    defaultPostRoll: number;
    /** Default crossfade duration in beats */
    defaultCrossfade: number;
    enabled: boolean;
};

export const punchRecordingStore = createStore<PunchRecordingState>({
    initialData: {
        captures: [],
        defaultPreRoll: 4,
        defaultPostRoll: 2,
        defaultCrossfade: 0.25,
        enabled: false,
    },
});
