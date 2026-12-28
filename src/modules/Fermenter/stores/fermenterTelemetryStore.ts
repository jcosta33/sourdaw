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

// The web lease's latest reading per device. Kept even while a native reading
// wins, so a native source that clears reveals the current web truth rather
// than a gap or a value the web graph has already replaced.
const webReadings = new Map<string, FermenterTelemetry>();
// The complete native source, replaced as one map on every transport poll.
let nativeReadings: TelemetryInstances = {};
const owners = new Map<string, object>();
let rafId: number | null = null;

// Native takes precedence over the web lease for each device while present.
function visibleReadings(): TelemetryInstances {
    const merged: Record<string, FermenterTelemetry> = Object.fromEntries(webReadings);
    for (const [deviceId, telemetry] of Object.entries(nativeReadings)) {
        merged[deviceId] = telemetry;
    }
    return merged;
}

function flushTelemetry(): void {
    rafId = null;
    store.set(visibleReadings());
}

function scheduleTelemetryFlush(): void {
    if (rafId !== null) {
        return;
    }
    if (typeof requestAnimationFrame !== 'undefined') {
        rafId = requestAnimationFrame(flushTelemetry);
    } else {
        rafId = window.setTimeout(flushTelemetry, 16);
    }
}

// The runtime supplies an already-copied scope buffer; retain its reference without copying.
function setFermenterTelemetry(deviceId: string, telemetry: FermenterTelemetry): void {
    webReadings.set(deviceId, telemetry);
    scheduleTelemetryFlush();
}

function clearWebReading(deviceId: string): void {
    webReadings.delete(deviceId);
    store.set(visibleReadings());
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
    clearWebReading(deviceId);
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
            clearWebReading(deviceId);
        },
    };
}

/**
 * Replace the complete native Fermenter telemetry source.
 *
 * Entries absent from `readings` disappear now, not at a later frame, so a
 * stopped engine, a shadowed session or a device that left the graph clears
 * the previous reading while the next poll can bring a fresh one. The native
 * entries win over the web lease's readings while present; those web readings
 * stay recorded and show again once the native source stops carrying them.
 */
export function updateNativeFermenterTelemetry(readings: Readonly<Record<string, FermenterTelemetry>>): void {
    nativeReadings = { ...readings };
    store.set(visibleReadings());
}

export function resetFermenterTelemetry(): void {
    owners.clear();
    webReadings.clear();
    nativeReadings = {};
    store.set({});
}
