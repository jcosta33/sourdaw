import { DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { readCommittedLoopStation, type CommittedLoopSlot } from '#/utils/loopStationProjectData';

type TrackLoopOwnership = {
    snapshot: (trackId: string) => CommittedLoopSlot[];
    stageRemove: (trackId: string) => () => void;
    stageRestore: (slots: CommittedLoopSlot[]) => () => void;
};

let provider: TrackLoopOwnership | undefined;

/** Composition supplies the separate owner whose rows follow Arrangement track removal and replay. */
export const trackLoopOwnership = {
    configure(value: TrackLoopOwnership): void {
        if (provider && provider !== value) {
            throw new Error('Track loop ownership is already configured');
        }
        provider = value;
    },
    read(caller: string): TrackLoopOwnership {
        if (!provider) {
            throw new Error(`${caller}: track loop ownership is not configured`);
        }
        return provider;
    },
    readForTrack(trackId: string): TrackLoopOwnership | undefined {
        if (provider) {
            return provider;
        }
        const slots = readCommittedLoopStation(getCrdtDoc(DOC_PREFIX_ROOT)?.loopStation).slots;
        if (slots.some((slot) => slot.trackId === trackId)) {
            throw new Error('The track has committed loops and their ownership port is not configured');
        }
        return undefined;
    },
};
