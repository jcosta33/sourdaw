import { trackStore, type Track } from '#/modules/Arrangement/stores';

import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { readNativeChain } from './readNativeChain';

function monitorIsOpen(): boolean {
    const session = nativeLiveGraphSession;
    return session.rolling && !session.monitorShadowed && !session.auditionOutputSuppressed;
}

/**
 * A plugin attached after Play can sound through its native rack without
 * becoming a projected source or downstream carrier. Require a realized
 * hosted instance on this strip before admitting its stock Gain control.
 */
export function captureLateHostedGainRack(trackId: string, deviceId: string) {
    const chain = readNativeChain(trackId);
    if (!chain || !monitorIsOpen()) {
        return null;
    }
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    const host = track?.devices.find(
        (device) =>
            device.type === 'external-plugin' && device.externalInstanceId !== undefined && chain.includes(device.id)
    );
    if (!host) {
        return null;
    }
    const hostedDevice = host;

    function matchesProjectTrack(projectTrack: Track | undefined): boolean {
        const gain = projectTrack?.devices.find((device) => device.id === deviceId);
        const currentHost = projectTrack?.devices.find((device) => device.id === hostedDevice.id);
        return (
            gain?.type === 'builtin-gain' &&
            currentHost?.type === 'external-plugin' &&
            currentHost.externalPluginId === hostedDevice.externalPluginId &&
            currentHost.externalInstanceId === hostedDevice.externalInstanceId
        );
    }

    if (!matchesProjectTrack(track)) {
        return null;
    }
    return {
        matchesProjectTrack,
        isCurrent(): boolean {
            const currentChain = readNativeChain(trackId);
            return (
                monitorIsOpen() &&
                currentChain?.includes(host.id) === true &&
                currentChain.includes(deviceId) &&
                matchesProjectTrack(trackStore.value?.tracks.find((candidate) => candidate.id === trackId))
            );
        },
    };
}
