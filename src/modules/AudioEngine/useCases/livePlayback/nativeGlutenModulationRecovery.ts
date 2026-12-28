import {
    cancelModulationRedelivery,
    isGlutenLeafModulated,
    requestModulationRedelivery,
} from '#/modules/Automation/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { modulationStore } from '#/modules/Automation/stores';

import { type AudioGraphBackend, type AudioGraphDeviceParameterTarget } from '../../models/AudioGraphBackend';
import { type EngineTransportPosition } from '../../models/EngineTransportPosition';

import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { isDeviceCarriedByNativeSession } from './isDeviceCarriedByNativeSession';

type Recovery = {
    leaf: AudioGraphDeviceParameterTarget;
    backend: AudioGraphBackend;
    sessionEpoch: number;
    root: ReturnType<typeof captureProjectRootIdentity>;
    incarnation: string;
    engineId: string;
    refusedAt: number;
    feedEpoch: number;
    ready: boolean;
};

const pending = new Map<string, Recovery>();
let unsubscribe: (() => void) | null = null;
type FeedAuthority = {
    backend: AudioGraphBackend | null;
    sessionEpoch: number;
    root: ReturnType<typeof captureProjectRootIdentity>;
};
let witness: { reading: EngineTransportPosition; feedEpoch: number; authority: FeedAuthority } | null = null;
function key(leaf: AudioGraphDeviceParameterTarget): string {
    return JSON.stringify([leaf.trackId, leaf.deviceId, leaf.parameterId]);
}

export function captureGlutenRecoveryWitness() {
    return witness;
}

export function captureGlutenFeedAuthority(): FeedAuthority {
    return {
        backend: nativeLiveGraphSession.backend,
        sessionEpoch: nativeLiveGraphSession.rearmEpoch,
        root: captureProjectRootIdentity(),
    };
}

function authorityIsCurrent(authority: FeedAuthority): boolean {
    return (
        authority.backend === nativeLiveGraphSession.backend &&
        authority.sessionEpoch === nativeLiveGraphSession.rearmEpoch &&
        authority.root === captureProjectRootIdentity()
    );
}

export function recordGlutenModulationRefusal(
    leaf: AudioGraphDeviceParameterTarget,
    backend: AudioGraphBackend,
    captured: typeof witness
): void {
    const reading = captured?.reading;
    if (
        !captured ||
        witness?.feedEpoch !== captured.feedEpoch ||
        !authorityIsCurrent(captured.authority) ||
        captured.authority.backend !== backend ||
        !reading?.playing ||
        !reading.engineIncarnation ||
        !reading.engineId ||
        !isGlutenLeafModulated(leaf.trackId, leaf.deviceId, leaf.parameterId)
    ) {
        return;
    }
    cancelModulationRedelivery(leaf.trackId, leaf.deviceId, leaf.parameterId);
    pending.set(key(leaf), {
        leaf,
        backend,
        sessionEpoch: nativeLiveGraphSession.rearmEpoch,
        root: captureProjectRootIdentity(),
        incarnation: reading.engineIncarnation,
        engineId: reading.engineId,
        refusedAt: performance.now() / 1000,
        feedEpoch: captured.feedEpoch,
        ready: false,
    });
    unsubscribe ??= modulationStore.subscribe(() => {
        for (const [id, item] of pending) {
            const { leaf: target } = item;
            if (!isGlutenLeafModulated(target.trackId, target.deviceId, target.parameterId)) {
                pending.delete(id);
                cancelModulationRedelivery(target.trackId, target.deviceId, target.parameterId);
            }
        }
        retireObserver();
    });
}

function retireObserver(): void {
    if (pending.size === 0 && unsubscribe) {
        unsubscribe();
        unsubscribe = null;
    }
}

export function clearGlutenModulationRecovery(leaf: AudioGraphDeviceParameterTarget): void {
    pending.delete(key(leaf));
    retireObserver();
    cancelModulationRedelivery(leaf.trackId, leaf.deviceId, leaf.parameterId);
}

export function resetGlutenModulationRecovery(): void {
    for (const { leaf } of pending.values()) {
        cancelModulationRedelivery(leaf.trackId, leaf.deviceId, leaf.parameterId);
    }
    pending.clear();
    retireObserver();
    witness = null;
}

export function observeGlutenModulationRecovery(
    reading: EngineTransportPosition,
    feedEpoch: number,
    sentSeconds: number,
    authority: FeedAuthority
): void {
    if (!authorityIsCurrent(authority)) {
        return;
    }
    witness = { reading, feedEpoch, authority };
    for (const [id, item] of pending) {
        const { leaf } = item;
        if (!recoveryIsCurrent(item, reading, feedEpoch)) {
            pending.delete(id);
            cancelModulationRedelivery(leaf.trackId, leaf.deviceId, leaf.parameterId);
            continue;
        }
        if (!item.ready && reading.running && reading.playing && sentSeconds > item.refusedAt) {
            item.ready = true;
            requestModulationRedelivery(leaf.trackId, leaf.deviceId, leaf.parameterId, () => {
                pending.delete(id);
                retireObserver();
                return (
                    witness !== null &&
                    witness.reading.running &&
                    witness.reading.playing &&
                    recoveryIsCurrent(item, witness.reading, witness.feedEpoch)
                );
            });
        }
    }
    retireObserver();
}

function recoveryIsCurrent(item: Recovery, reading: EngineTransportPosition, feedEpoch: number): boolean {
    const { leaf } = item;
    return (
        authorityIsCurrent({ backend: item.backend, sessionEpoch: item.sessionEpoch, root: item.root }) &&
        feedEpoch === item.feedEpoch &&
        reading.engineIncarnation === item.incarnation &&
        reading.engineId === item.engineId &&
        isDeviceCarriedByNativeSession(leaf.trackId, leaf.deviceId, 'signal-path') &&
        isGlutenLeafModulated(leaf.trackId, leaf.deviceId, leaf.parameterId)
    );
}
