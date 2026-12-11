import { type OfflineRegisteredParameterChaseProjector } from '../repositories/offlineScheduler/offlineMidiEventProjectorState';

let registeredFold: OfflineRegisteredParameterChaseProjector | null = null;

/**
 * The fold of stored RPN, NRPN and data-entry messages into the state a chase
 * restores. The AudioEngine may not import MIDI's machine, so the composition
 * root (`#/app/configureOfflineRenderProjections`) fills this once at boot,
 * through `configureOfflineMidiEventProjection`, before anything can start
 * playback.
 */
export const registeredParameterChase = {
    fill(fold: OfflineRegisteredParameterChaseProjector): void {
        registeredFold = fold;
    },
    /**
     * The registered fold. Reading before registration throws rather than
     * answering "chase nothing": an empty fold would send the instrument no
     * RPN or NRPN state, with no sign of the wiring fault.
     */
    read(caller: string): OfflineRegisteredParameterChaseProjector {
        if (registeredFold === null) {
            throw new Error(
                `${caller}: the registered-parameter chase is not registered; call configureOfflineRenderProjections() from #/app/configureOfflineRenderProjections (bootstrap does this)`
            );
        }
        return registeredFold;
    },
};
