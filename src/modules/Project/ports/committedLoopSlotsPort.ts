import { type CommittedLoopStation } from '#/utils/loopStationProjectData';

type CommittedLoopSlotsPort = {
    readSlots: () => CommittedLoopStation['slots'];
    subscribe: (listener: () => void) => () => void;
};

let registeredPort: CommittedLoopSlotsPort | null = null;

/**
 * Project may not import SessionLauncher, which owns the committed loop slots, so the
 * composition root fills this from SessionLauncher's contract surface.
 */
export const committedLoopSlotsPort = {
    configure(port: CommittedLoopSlotsPort): void {
        registeredPort = port;
    },
    /** Reading before registration throws: answering with no slots would hide missing loop audio. */
    read(caller: string): CommittedLoopSlotsPort {
        if (registeredPort === null) {
            throw new Error(
                `${caller}: the committed loop slot reader is not registered; call registerSupportingServicePorts() from #/app/registerSupportingServicePorts (bootstrap does this)`
            );
        }
        return registeredPort;
    },
};
