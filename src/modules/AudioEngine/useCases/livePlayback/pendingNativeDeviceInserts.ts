import { trackStore, type Device, type Track } from '#/modules/Arrangement/stores';

import {
    type AudioGraphBackend,
    type AudioGraphCommand,
    type AudioGraphStripReport,
} from '../../models/AudioGraphBackend';

import { captureLateHostedGainRack } from './captureLateHostedGainRack';
import { isDeviceCarriedByNativeSession } from './isDeviceCarriedByNativeSession';
import { nativeBuiltinBody, type NativeBuiltinBody } from './nativeBuiltinBodies';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { projectsToDifferentNativeBank } from './projectsToDifferentNativeBank';
import { readNativeChain } from './readNativeChain';
import { sendNativeDeviceParameters, type NativeDeviceParameterWrite } from './sendNativeDeviceParameters';

type PendingInsert = {
    device: Device;
    body: NativeBuiltinBody;
    epoch: number;
    applied: boolean;
    invalidated: boolean;
    settled: boolean;
    lastWrite?: Promise<boolean>;
};

type LateHostedRack = NonNullable<ReturnType<typeof captureLateHostedGainRack>>;

function createRegistry() {
    return {
        insertsByBackend: new WeakMap<AudioGraphBackend, Map<string, Map<string, PendingInsert>>>(),
        lateHostedByStrip: new Map<string, Set<LateHostedRack>>(),
    };
}

let registry = createRegistry();

function reset(): void {
    // Graph teardown can precede the queued native stop and its epoch change.
    registry = createRegistry();
}

function pendingInsert(backend: AudioGraphBackend, trackId: string, deviceId: string): PendingInsert | undefined {
    return registry.insertsByBackend.get(backend)?.get(trackId)?.get(deviceId);
}

function invalidateSupersededLateHostedRacks(track: Track): void {
    const racks = registry.lateHostedByStrip.get(track.id);
    if (!racks) {
        return;
    }
    for (const rack of racks) {
        if (!rack.matchesProjectTrack(track)) {
            racks.delete(rack);
        }
    }
}

function sendLateHostedGain(
    write: NativeDeviceParameterWrite,
    rack: LateHostedRack,
    isTargetCurrent: () => boolean
): Promise<boolean> {
    const capturedRegistry = registry;
    const { trackId } = write;
    const racks = capturedRegistry.lateHostedByStrip.get(trackId) ?? new Set<LateHostedRack>();
    racks.add(rack);
    capturedRegistry.lateHostedByStrip.set(trackId, racks);
    const result = sendNativeDeviceParameters(
        write,
        () => registry === capturedRegistry && racks.has(rack) && isTargetCurrent() && rack.isCurrent()
    );
    function forget(): void {
        racks.delete(rack);
        if (racks.size === 0 && capturedRegistry.lateHostedByStrip.get(trackId) === racks) {
            capturedRegistry.lateHostedByStrip.delete(trackId);
        }
    }
    void result.then(forget, forget);
    return result;
}

function sameDevice(before: Device, after: Device | undefined): boolean {
    return (
        after !== undefined &&
        after.type === before.type &&
        after.externalPluginId === before.externalPluginId &&
        after.externalInstanceId === before.externalInstanceId &&
        (after.deviceState === before.deviceState || !projectsToDifferentNativeBank(before, after))
    );
}

function invalidateSupersededInserts(
    byDevice: Map<string, PendingInsert>,
    devices: readonly Device[],
    rearmEpoch: number
): void {
    const afterById = new Map(devices.map((device) => [device.id, device]));
    for (const [id, insert] of byDevice) {
        if (insert.epoch !== rearmEpoch || !sameDevice(insert.device, afterById.get(id))) {
            insert.invalidated = true;
        }
    }
}

function registerAddedDevices(
    { before, after }: { before: Track; after: Track },
    chain: readonly string[],
    byDevice: Map<string, PendingInsert>,
    rearmEpoch: number
): Map<string, PendingInsert> {
    const priorIds = new Set(before.devices.map((device) => device.id));
    const inserts = new Map<string, PendingInsert>();
    for (const device of after.devices) {
        if (priorIds.has(device.id)) {
            continue;
        }
        const previous = byDevice.get(device.id);
        // While undo restores an in-flight addition, the old body's report can
        // reach the renderer before the queued removal has cleared the chain.
        const hasCurrentMarker = previous?.epoch === rearmEpoch;
        if (hasCurrentMarker ? !previous.invalidated : chain.includes(device.id)) {
            continue;
        }
        const body = nativeBuiltinBody(device.type);
        if (!body) {
            continue;
        }
        const insert = { device, body, epoch: rearmEpoch, applied: false, invalidated: false, settled: false };
        byDevice.set(device.id, insert);
        inserts.set(device.id, insert);
    }
    return inserts;
}

/**
 * Register additions before the mirror enters the session queue. A parameter
 * write can then take the next place in the same queue even if the graph has
 * yet to start the insert. Only the batch that owns this marker can admit it.
 */
function begin(before: Track, after: Track) {
    invalidateSupersededLateHostedRacks(after);
    const { backend, rearmEpoch, rolling } = nativeLiveGraphSession;
    if (!backend || !rolling) {
        return undefined;
    }
    const chain = readNativeChain(after.id);
    if (!chain) {
        return undefined;
    }
    const byStrip = registry.insertsByBackend.get(backend) ?? new Map<string, Map<string, PendingInsert>>();
    const byDevice = byStrip.get(after.id) ?? new Map<string, PendingInsert>();
    invalidateSupersededInserts(byDevice, after.devices, rearmEpoch);
    const inserts = registerAddedDevices({ before, after }, chain, byDevice, rearmEpoch);
    if (inserts.size === 0) {
        return undefined;
    }
    byStrip.set(after.id, byDevice);
    registry.insertsByBackend.set(backend, byStrip);

    return {
        acknowledge(
            appliedBackend: AudioGraphBackend,
            commands: readonly AudioGraphCommand[],
            reports: readonly AudioGraphStripReport[]
        ): void {
            if (
                appliedBackend !== backend ||
                nativeLiveGraphSession.backend !== backend ||
                nativeLiveGraphSession.rearmEpoch !== rearmEpoch
            ) {
                return;
            }
            for (const [id, insert] of inserts) {
                insert.applied =
                    commands.some(
                        (command) =>
                            command.kind === 'insert-device' &&
                            command.trackId === after.id &&
                            command.device.id === id &&
                            command.device.type === insert.device.type
                    ) && reports.some((report) => report.id === after.id && report.deviceIds.includes(id));
            }
        },
        settle(): void {
            for (const [id, insert] of inserts) {
                insert.settled = true;
                function forget(): void {
                    if (byDevice.get(id) !== insert) {
                        return;
                    }
                    byDevice.delete(id);
                    if (byDevice.size === 0) {
                        byStrip.delete(after.id);
                    }
                }
                // A newer edit can still invalidate the marker until every
                // write that captured it has reached its place in the queue.
                if (insert.lastWrite) {
                    void insert.lastWrite.then(forget, forget);
                } else {
                    forget();
                }
            }
        },
    };
}

function writeParameter(trackId: string, deviceId: string, paramId: string, value: number): boolean {
    return writePendingParameters(trackId, deviceId, paramId, value);
}

function writeParameters(
    trackId: string,
    deviceId: string,
    parameters: readonly (readonly [string, number])[]
): boolean {
    const first = parameters[0];
    if (!first) {
        return false;
    }
    return writePendingParameters(trackId, deviceId, first[0], parameters);
}

function writePendingParameters(
    trackId: string,
    deviceId: string,
    paramId: string,
    valueOrEntries: number | readonly (readonly [string, number])[]
): boolean {
    const { backend, rearmEpoch, rolling } = nativeLiveGraphSession;
    if (!backend || !rolling) {
        return false;
    }
    const insert = pendingInsert(backend, trackId, deviceId);
    if (!insert || insert.epoch !== rearmEpoch) {
        return false;
    }
    if (insert.invalidated) {
        return true;
    }
    if (insert.settled) {
        return false;
    }
    const currentBackend = backend;
    const pending = insert;
    let values: Record<string, number>;
    let hostedParamId: string | undefined;
    if (typeof valueOrEntries === 'number') {
        values = { [insert.body.parameterName(paramId)]: valueOrEntries };
        hostedParamId = paramId;
    } else {
        const first = valueOrEntries[0];
        if (!first) {
            return false;
        }
        values = { [insert.body.parameterName(first[0])]: first[1] };
        let skipFirst = true;
        for (const [nextParamId, nextValue] of valueOrEntries) {
            if (skipFirst) {
                skipFirst = false;
                continue;
            }
            values[insert.body.parameterName(nextParamId)] = nextValue;
        }
    }
    sendPendingInsertParameter({ trackId, deviceId, values }, insert, isCurrentInsertion, hostedParamId);
    return true;

    function isCurrentInsertion(): boolean {
        if (
            !pending.applied ||
            pending.invalidated ||
            pendingInsert(currentBackend, trackId, deviceId) !== pending ||
            nativeLiveGraphSession.backend !== currentBackend ||
            nativeLiveGraphSession.rearmEpoch !== rearmEpoch ||
            !nativeLiveGraphSession.rolling
        ) {
            return false;
        }
        const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
        return sameDevice(
            pending.device,
            track?.devices.find((device) => device.id === deviceId)
        );
    }
}

function sendPendingInsertParameter(
    write: NativeDeviceParameterWrite,
    insert: PendingInsert,
    isCurrentInsertion: () => boolean,
    hostedParamId: string | undefined
): void {
    const { trackId, deviceId } = write;
    if (nativeLiveGraphSession.carriedStripIds.has(trackId) || nativeLiveGraphSession.downstreamStripIds.has(trackId)) {
        insert.lastWrite = sendNativeDeviceParameters(
            write,
            () => isCurrentInsertion() && isDeviceCarriedByNativeSession(trackId, deviceId, 'signal-path')
        );
        return;
    }
    if (
        hostedParamId !== undefined &&
        insert.device.type === 'builtin-gain' &&
        insert.body.addressesParameter(hostedParamId)
    ) {
        const rack = captureLateHostedGainRack(trackId, deviceId);
        if (rack) {
            insert.lastWrite = sendLateHostedGain(write, rack, isCurrentInsertion);
        }
    }
}

function writeAcknowledgedLateHostedGain(trackId: string, deviceId: string, paramId: string, value: number): void {
    const body = nativeBuiltinBody('builtin-gain');
    const { backend, rearmEpoch } = nativeLiveGraphSession;
    const chain = readNativeChain(trackId);
    if (!body?.addressesParameter(paramId) || !backend || !chain?.includes(deviceId)) {
        return;
    }
    const rack = captureLateHostedGainRack(trackId, deviceId);
    if (!rack) {
        return;
    }
    const values = { [body.parameterName(paramId)]: value };
    void sendLateHostedGain(
        { trackId, deviceId, values },
        rack,
        () => nativeLiveGraphSession.backend === backend && nativeLiveGraphSession.rearmEpoch === rearmEpoch
    );
}

export const pendingNativeDeviceInserts = {
    begin,
    reset,
    writeParameter,
    writeParameters,
    writeAcknowledgedLateHostedGain,
};
