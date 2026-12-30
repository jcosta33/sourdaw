import { type CommittedLoopSlot } from '#/utils/loopStationProjectData';

export type LoopStationTakePublication = {
    slot: CommittedLoopSlot;
    previousBufferId?: string;
    isCurrent: () => boolean;
    install: () => void;
};

export const loopStationTakePublications = new Map<string, LoopStationTakePublication>();
