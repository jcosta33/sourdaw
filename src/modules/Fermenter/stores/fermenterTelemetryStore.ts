import { createStore } from '#/infra/store/createStore';
import { type ReadableStore } from '#/infra/store/types';

export type FermenterTelemetry = Readonly<{ peakL: number; peakR: number; scopeBuffer: Float32Array }>;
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
let rafId: number | null = null;

function flushTelemetry(): void {
    rafId = null;
    if (queue.size === 0) return;
    const instances = { ...store.value };
    for (const [deviceId, data] of queue) instances[deviceId] = data;
    queue.clear();
    store.set(instances);
}

// The runtime supplies an already-copied scope buffer; retain its reference without copying.
export function setFermenterTelemetry(deviceId: string, peakL: number, peakR: number, scopeBuffer: Float32Array): void {
    queue.set(deviceId, { peakL, peakR, scopeBuffer });
    if (rafId === null) {
        rafId =
            typeof requestAnimationFrame !== 'undefined'
                ? requestAnimationFrame(flushTelemetry)
                : window.setTimeout(flushTelemetry, 16);
    }
}

export function resetFermenterTelemetry(): void {
    queue.clear();
    store.set({});
}
