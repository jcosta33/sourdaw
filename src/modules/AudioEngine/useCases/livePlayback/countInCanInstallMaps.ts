import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { type captureSavedClapDetectorStart } from './captureSavedClapDetectorStart';
import { isHostedPluginDevice } from './isHostedPluginDevice';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { type StartNativeLiveGraphSessionInput } from './nativeSessionStartTypes';
import { type prepareNativeSessionStart } from './prepareNativeSessionStart';

type PreparedSession = Extract<ReturnType<typeof prepareNativeSessionStart>, { outcome: 'prepared' }>;

function commandHasHostedPlugin(command: AudioGraphCommand): boolean {
    if (command.kind === 'create-track-strip' || command.kind === 'create-bus-strip') {
        return command.devices.some(isHostedPluginDevice);
    }
    if (command.kind === 'insert-device') {
        return isHostedPluginDevice(command.device);
    }
    return false;
}

function isCountInEligibleSession(
    prepared: PreparedSession,
    savedDetector: ReturnType<typeof captureSavedClapDetectorStart>
): boolean {
    if (savedDetector !== null || nativeLiveGraphSession.backend === null || nativeLiveGraphSession.rolling) {
        return false;
    }
    if (prepared.waitsForModels || prepared.monitor !== 'audible' || nativeLiveGraphSession.auditionOwner !== null) {
        return false;
    }
    return true;
}

export function countInCanInstallMaps(
    prepared: PreparedSession,
    session: StartNativeLiveGraphSessionInput,
    savedDetector: ReturnType<typeof captureSavedClapDetectorStart>
): boolean {
    const transport = session.transport;
    if (transport.kind !== 'held' || !transport.countIn) {
        return false;
    }
    if (!isCountInEligibleSession(prepared, savedDetector)) {
        return false;
    }
    if (session.transportMaps.loopRegion?.enabled || prepared.topology.inputMonitoredTrackIds.size > 0) {
        return false;
    }
    return !prepared.firstCommands.some(commandHasHostedPlugin);
}
