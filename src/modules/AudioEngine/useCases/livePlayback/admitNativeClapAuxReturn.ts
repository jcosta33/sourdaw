import { clapAuxReturnStore, readClapAuxReturnWitness } from '#/modules/Routing/stores';

import { type AudioGraphApplyResult, type AudioGraphBackend } from '../../models/AudioGraphBackend';
import { nativeClapAuxReturnStatusStore } from '../../stores/nativeClapAuxReturnStatusStore';

import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { waitForNativeMonitorFence } from './waitForNativeMonitorFence';

export async function admitNativeClapAuxReturn(backend: AudioGraphBackend, topology: AudioGraphApplyResult) {
    const route = clapAuxReturnStore.value?.route;
    if (!route) {
        nativeClapAuxReturnStatusStore.set({ route: null, active: false, reason: null });
        return;
    }
    const witness = readClapAuxReturnWitness(route);
    const ownsSelection = () => clapAuxReturnStore.value?.route === route;
    const refuse = (reason: string) => {
        if (ownsSelection()) {
            nativeClapAuxReturnStatusStore.set({ route, active: false, reason, layoutWitness: witness?.layoutWitness });
        }
    };
    if (!witness) {
        refuse('Select the auxiliary output on the currently loaded CLAP instrument.');
        return;
    }
    if (!(await waitForNativeMonitorFence(topology, ownsSelection, (position) => !position.playing))) {
        refuse('The native graph did not settle while stopped.');
        return;
    }
    const result = await backend.apply({
        schemaVersion: 1,
        commands: [
            {
                kind: 'connect-clap-aux-return',
                sourceTrackId: route.sourceTrackId,
                busId: route.busId,
                source: {
                    deviceId: route.deviceId,
                    instanceId: witness.instanceId,
                    layoutWitness: witness.layoutWitness,
                    portId: route.portId,
                },
            },
        ],
    });
    if (result.application !== 'applied') {
        refuse(result.reason);
        return;
    }
    let ready = false;
    const settled = await waitForNativeMonitorFence(
        result,
        () => true,
        (position) => {
            ready = position.clapAuxReturnReady === true;
            return !position.playing;
        }
    );
    if (settled && ready && ownsSelection()) {
        nativeClapAuxReturnStatusStore.set({ route, active: true, reason: null, layoutWitness: witness.layoutWitness });
        return;
    }
    await backend.apply({ schemaVersion: 1, commands: [{ kind: 'disconnect-clap-aux-return' }] });
    refuse(
        settled
            ? 'This return needs latency alignment at the instrument or receiving Bus.'
            : 'The native return did not settle while stopped.'
    );
}

/** Release the old live edge after a stopped project action commits. The next Play admits the new intent. */
export function clearParkedNativeClapAuxReturn(): Promise<void> {
    return queueOnNativeLiveGraphSession(async () => {
        const { backend, rolling } = nativeLiveGraphSession;
        if (!backend || rolling || !nativeClapAuxReturnStatusStore.value?.active) {
            return;
        }
        const result = await backend.apply({ schemaVersion: 1, commands: [{ kind: 'disconnect-clap-aux-return' }] });
        if (result.application === 'applied') {
            nativeClapAuxReturnStatusStore.set({ route: null, active: false, reason: null });
        }
    });
}
