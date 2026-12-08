import { clapAuxReturnStore, readClapAuxReturnWitness } from '#/modules/Routing/stores';

import { type AudioGraphApplyResult, type AudioGraphBackend } from '../../models/AudioGraphBackend';
import { type EngineTransportPosition } from '../../models/EngineTransportPosition';
import {
    invalidatedClapAuxReturnReason,
    nativeClapAuxReturnStatusStore,
} from '../../stores/nativeClapAuxReturnStatusStore';

import { waitForNativeMonitorFence } from './waitForNativeMonitorFence';

function refusalForReadiness(readiness: EngineTransportPosition['clapAuxReturnReadiness']): string {
    if (readiness === 'activation-invalidated') {
        return invalidatedClapAuxReturnReason;
    }
    if (readiness === 'needs-latency-alignment') {
        return 'This return needs latency alignment at the instrument or receiving Bus.';
    }
    return 'The native return did not settle while stopped.';
}

export async function admitNativeClapAuxReturn(backend: AudioGraphBackend, topology: AudioGraphApplyResult) {
    const selection = clapAuxReturnStore.value?.route;
    if (!selection) {
        nativeClapAuxReturnStatusStore.set({ route: null, active: false, reason: null });
        return;
    }
    const route = selection;
    const witness = readClapAuxReturnWitness(route);
    function ownsSelection() {
        return clapAuxReturnStore.value?.route === route;
    }

    function refuse(reason: string) {
        if (ownsSelection()) {
            nativeClapAuxReturnStatusStore.set({ route, active: false, reason, layoutWitness: witness?.layoutWitness });
        }
    }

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
    const settled = await waitForNativeMonitorFence(result, ownsSelection, (position) => !position.playing);
    if (settled?.engineIncarnation && settled.clapAuxReturnReadiness === 'ready' && ownsSelection()) {
        nativeClapAuxReturnStatusStore.set({
            route,
            active: true,
            reason: null,
            layoutWitness: witness.layoutWitness,
            admission: { engineIncarnation: settled.engineIncarnation, batchesApplied: settled.batchesApplied },
        });
        return;
    }
    await backend.apply({ schemaVersion: 1, commands: [{ kind: 'disconnect-clap-aux-return' }] });
    refuse(refusalForReadiness(settled?.clapAuxReturnReadiness));
}
