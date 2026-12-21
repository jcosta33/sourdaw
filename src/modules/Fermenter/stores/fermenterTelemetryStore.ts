import { createStore } from '#/infra/store/createStore';
import { type ReadableStore } from '#/infra/store/types';

export type FermenterTelemetry = Readonly<{
    peakL: number;
    peakR: number;
    scopeBuffer: Float32Array;
    activeVoices?: number | undefined;
}>;
type TelemetryInstances = Readonly<Record<string, FermenterTelemetry>>;

const store = createStore<TelemetryInstances>({ initialData: {} });

// Expose only the read operations needed by local telemetry consumers.
export const fermenterTelemetry: ReadableStore<TelemetryInstances> = {
    get value() {
        return store.value;
    },
    subscribe: store.subscribe,
    subscribeReact: store.subscribeReact,
    getSnapshot: store.getSnapshot,
};

const queue = new Map<string, FermenterTelemetry>();
const owners = new Map<string, object>();
let rafId: number | null = null;

function flushTelemetry(): void {
    rafId = null;
    if (queue.size === 0) {
        return;
    }
    const instances = { ...store.value, ...Object.fromEntries(queue) };
    queue.clear();
    store.set(instances);
}

// The runtime supplies an already-copied scope buffer; retain its reference without copying.
function setFermenterTelemetry(deviceId: string, telemetry: FermenterTelemetry): void {
    queue.set(deviceId, telemetry);
    if (rafId === null) {
        if (typeof requestAnimationFrame !== 'undefined') {
            rafId = requestAnimationFrame(flushTelemetry);
        } else {
            rafId = window.setTimeout(flushTelemetry, 16);
        }
    }
}

export function selectFermenterActiveVoiceCount(
    state: Readonly<Record<string, FermenterTelemetry>> | null,
    deviceId: string
): number | undefined {
    return state?.[deviceId]?.activeVoices;
}

export function acquireFermenterTelemetry(deviceId: string): {
    publish: (telemetry: FermenterTelemetry) => void;
    release: () => void;
} {
    const owner = {};
    owners.set(deviceId, owner);
    queue.delete(deviceId);
    function clear(): void {
        const instances = store.value;
        if (instances === null || !Object.hasOwn(instances, deviceId)) {
            return;
        }
        const { [deviceId]: _removed, ...rest } = instances;
        store.set(rest);
    }
    clear();
    return {
        publish: (telemetry) => {
            if (owners.get(deviceId) === owner) {
                setFermenterTelemetry(deviceId, telemetry);
            }
        },
        release: () => {
            if (owners.get(deviceId) !== owner) {
                return;
            }
            owners.delete(deviceId);
            queue.delete(deviceId);
            clear();
        },
    };
}

export function resetFermenterTelemetry(): void {
    owners.clear();
    queue.clear();
    store.set({});
}
