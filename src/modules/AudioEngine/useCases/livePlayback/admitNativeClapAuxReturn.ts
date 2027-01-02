import { type ClapAuxReturn } from '#/modules/Routing/events';
import {
    clapAuxReturnKey,
    getClapAuxReturns,
    readClapAuxReturn,
    readClapAuxReturnWitness,
} from '#/modules/Routing/stores';

import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphCommand,
} from '../../models/AudioGraphBackend';
import { type ClapAuxReturnReadiness } from '../../models/EngineTransportPosition';
import {
    captureNativeClapAuxReturnRecordingRelease,
    invalidatedClapAuxReturnReason,
    nativeClapAuxReturnStatusStore,
    setNativeClapAuxReturnStatus,
} from '../../stores/nativeClapAuxReturnStatusStore';

import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { waitForNativeMonitorFence } from './waitForNativeMonitorFence';

function refusalForReadiness(readiness: ClapAuxReturnReadiness | undefined): string {
    if (readiness === 'activation-invalidated') {
        return invalidatedClapAuxReturnReason;
    }
    if (readiness === 'needs-latency-alignment') {
        return 'This return needs latency alignment at the instrument or receiving Bus.';
    }
    return 'The native return did not settle while stopped.';
}

function stillOwnsReturn(route: ClapAuxReturn, witness: ReturnType<typeof readClapAuxReturnWitness>): boolean {
    return (
        clapAuxReturnKey(readClapAuxReturn(route.busId)) === clapAuxReturnKey(route) &&
        readClapAuxReturnWitness(route) === witness
    );
}

function buildDisconnectAuxReturnCommand(route: ClapAuxReturn, engineIncarnation: string): AudioGraphCommand {
    if ('portName' in route) {
        return { kind: 'disconnect-vst3-aux-return', busId: route.busId, engineIncarnation };
    }
    return { kind: 'disconnect-clap-aux-return', busId: route.busId, engineIncarnation };
}

function buildConnectAuxReturnCommand(
    route: ClapAuxReturn,
    witness: NonNullable<ReturnType<typeof readClapAuxReturnWitness>>
): AudioGraphCommand {
    if ('portName' in route) {
        return {
            kind: 'connect-vst3-aux-return',
            sourceTrackId: route.sourceTrackId,
            busId: route.busId,
            source: {
                deviceId: route.deviceId,
                instanceId: witness.instanceId,
                layoutWitness: witness.layoutWitness,
                portName: route.portName,
            },
        };
    }
    return {
        kind: 'connect-clap-aux-return',
        sourceTrackId: route.sourceTrackId,
        busId: route.busId,
        source: {
            deviceId: route.deviceId,
            instanceId: witness.instanceId,
            layoutWitness: witness.layoutWitness,
            portId: route.portId,
        },
    };
}

function missingWitnessReason(route: ClapAuxReturn): string {
    if ('portName' in route) {
        return 'Select the auxiliary output on the currently loaded VST3 instrument.';
    }
    return 'Select the auxiliary output on the currently loaded CLAP instrument.';
}

async function detachStagedReturn(
    backend: AudioGraphBackend,
    route: ClapAuxReturn,
    engineIncarnation: string
): Promise<void> {
    const format = 'portName' in route ? 'VST3' : 'CLAP';
    const result = await backend.apply({
        schemaVersion: 1,
        commands: [buildDisconnectAuxReturnCommand(route, engineIncarnation)],
    });
    if (result.application !== 'applied') {
        throw new Error(`The staged ${format} return could not be released. ${result.reason}`);
    }
}

async function admitReturn(backend: AudioGraphBackend, topology: AudioGraphApplyResult, route: ClapAuxReturn) {
    const { busId } = route;
    const witness = readClapAuxReturnWitness(route);
    function ownsSelection() {
        return stillOwnsReturn(route, witness);
    }

    function refuse(reason: string) {
        if (ownsSelection()) {
            setNativeClapAuxReturnStatus(busId, { route, active: false, reason, witness });
        }
    }

    if (!witness) {
        refuse(missingWitnessReason(route));
        return;
    }
    if (!(await waitForNativeMonitorFence(topology, ownsSelection, (position) => !position.playing))) {
        refuse('The native graph did not settle while stopped.');
        return;
    }
    const result = await backend.apply({
        schemaVersion: 1,
        commands: [buildConnectAuxReturnCommand(route, witness)],
    });
    if (result.application !== 'applied') {
        refuse(result.reason);
        return;
    }
    const settled = await waitForNativeMonitorFence(result, ownsSelection, (position) => !position.playing);
    const readiness = settled?.clapAuxReturnReadiness?.[busId];
    if (settled?.engineIncarnation && result.admittedBatch !== undefined && readiness === 'ready' && ownsSelection()) {
        setNativeClapAuxReturnStatus(busId, {
            route,
            active: true,
            reason: null,
            witness,
            admission: {
                engineIncarnation: settled.engineIncarnation,
                batchesApplied: settled.batchesApplied,
                connectedBatch: result.admittedBatch,
            },
        });
        return;
    }
    // Start owns the session queue through this cleanup. A newer project
    // selection can suppress status publication but cannot take this edge.
    if (result.engineIncarnation) {
        await detachStagedReturn(backend, route, result.engineIncarnation);
    }
    refuse(refusalForReadiness(readiness));
}

async function waitForStoppedReplacement(result: AudioGraphApplyResult, release: () => void): Promise<void> {
    const epoch = nativeLiveGraphSession.rearmEpoch;
    if (
        await waitForNativeMonitorFence(
            result,
            () => nativeLiveGraphSession.rearmEpoch === epoch,
            (position) => !position.playing
        )
    ) {
        release();
    }
}

export async function admitNativeClapAuxReturn(
    backend: AudioGraphBackend,
    topology: AudioGraphApplyResult
): Promise<void> {
    const releaseRecording = captureNativeClapAuxReturnRecordingRelease();
    if (releaseRecording) {
        await waitForStoppedReplacement(topology, releaseRecording);
    }
    nativeClapAuxReturnStatusStore.set({});
    for (const route of getClapAuxReturns()) {
        await admitReturn(backend, topology, route);
    }
    // A settled return can lose its selection while its sibling is still awaiting its callback.
    const settledCount = Object.keys(nativeClapAuxReturnStatusStore.value ?? {}).length;
    for (let checked = 0; checked < settledCount; checked += 1) {
        const stale = Object.values(nativeClapAuxReturnStatusStore.value ?? {}).find(
            (status) => status?.admission && !stillOwnsReturn(status.route, status.witness)
        );
        if (!stale?.admission) {
            return;
        }
        setNativeClapAuxReturnStatus(stale.route.busId, undefined);
        await detachStagedReturn(backend, stale.route, stale.admission.engineIncarnation);
    }
}
