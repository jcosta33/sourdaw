import { type AudioGraphCommand } from '../../models/AudioGraphBackend';
import { type createNativeLiveGraphBackend } from '../../repositories/nativeGraph/createNativeLiveGraphBackend';

import { applyTopologyBatch, type TopologyBatchOutcome } from './applyTopologyBatch';
import { type captureSavedClapDetectorStart } from './captureSavedClapDetectorStart';
import { countInCanInstallMaps } from './countInCanInstallMaps';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { type StartNativeLiveGraphSessionInput } from './nativeSessionStartTypes';
import { type prepareNativeSessionStart } from './prepareNativeSessionStart';

type PreparedSession = Extract<ReturnType<typeof prepareNativeSessionStart>, { outcome: 'prepared' }>;
type CountInGuard = Readonly<{ stillOwnsRequest: () => boolean; mapsCurrent: () => boolean }>;

function isCountInValid(
    priorBackend: ReturnType<typeof createNativeLiveGraphBackend> | null,
    countIn: CountInGuard | undefined
): boolean {
    if (!countIn) {
        return true;
    }
    return nativeLiveGraphSession.backend === priorBackend && countIn.stillOwnsRequest() && countIn.mapsCurrent();
}

export async function applyFirstSessionTopology(input: {
    prepared: PreparedSession;
    session: StartNativeLiveGraphSessionInput;
    savedDetector: ReturnType<typeof captureSavedClapDetectorStart>;
    claimInitialNativeCarriers: (prepared: PreparedSession) => void;
}): Promise<Readonly<{ started: TopologyBatchOutcome; deferCountInCarrier: boolean; countInSuperseded: boolean }>> {
    const { prepared, session, savedDetector, claimInitialNativeCarriers } = input;
    const { backend, firstCommands } = prepared;
    const deferCountInCarrier = countInCanInstallMaps(prepared, session, savedDetector);
    const priorBackend = nativeLiveGraphSession.backend;
    const countIn = session.transport.kind === 'held' ? session.transport.countIn : undefined;
    if (!deferCountInCarrier) {
        claimInitialNativeCarriers(prepared);
    }
    let commands: readonly AudioGraphCommand[] = firstCommands;
    if (deferCountInCarrier) {
        commands = [{ kind: 'set-transport-maps', maps: session.transportMaps }, ...firstCommands];
    }
    let started = await applyTopologyBatch({ backend, commands });
    if (deferCountInCarrier && started.outcome === 'refused' && countIn && isCountInValid(priorBackend, countIn)) {
        started = await applyTopologyBatch({ backend, commands: firstCommands });
    }
    const countInSuperseded = started.outcome === 'refused' && !isCountInValid(priorBackend, countIn);
    return { started, deferCountInCarrier, countInSuperseded };
}
