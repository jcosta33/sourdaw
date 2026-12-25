import { COMPRESSOR_AUTO_MAKEUP_TWIN_NODE } from '../../models/DeviceParamLaws';

/**
 * Duration (in seconds) prepended before beat 0 when an offline Web Audio
 * render contains an active built-in Compressor or Limiter.
 *
 * Chromium/Blink's `DynamicsCompressorKernel::Reset()` initializes its internal
 * `detector_average_` to `0.0f` instead of `1.0f`, causing the attack branch to
 * run on frame 0 even at neutral settings. Priming `attack = 1, release = 0`
 * across this 100 ms pre-roll settles the detector within 0.0001 dB of unity
 * even when the user configures `attack = 0.1 ms, release = 1000 ms`.
 */
export const DYNAMICS_COMPRESSOR_WARMUP_SECONDS = 0.1;

export const DYNAMICS_COMPRESSOR_DEVICE_TYPES = ['builtin-compressor', 'builtin-limiter'] as const;

const DYNAMICS_COMPRESSOR_TYPE_SET: ReadonlySet<string> = new Set(DYNAMICS_COMPRESSOR_DEVICE_TYPES);

type TrackWithDevices = {
    devices: readonly { type: string; bypassed?: boolean }[];
};

type WarmupDeviceEntry = {
    deviceType: string;
    node?: {
        nodes?: readonly unknown[];
        namedNodes?: Readonly<Record<string, unknown>>;
    };
};

type WarmupParam = {
    value: number;
    setValueAtTime: (value: number, startTime: number) => unknown;
};

type WarmupCompressorNode = {
    attack?: unknown;
    release?: unknown;
};

function isWarmupParam(value: unknown): value is WarmupParam {
    return (
        typeof value === 'object' &&
        value !== null &&
        typeof (value as { value?: unknown }).value === 'number' &&
        typeof (value as { setValueAtTime?: unknown }).setValueAtTime === 'function'
    );
}

function collectDynamicsCompressorNodes(
    deviceEntriesByTrack: ReadonlyMap<string, readonly WarmupDeviceEntry[]>
): WarmupCompressorNode[] {
    const nodes: WarmupCompressorNode[] = [];
    for (const entries of deviceEntriesByTrack.values()) {
        for (const entry of entries) {
            if (!DYNAMICS_COMPRESSOR_TYPE_SET.has(entry.deviceType)) {
                continue;
            }
            const node = entry.node;
            if (!node) {
                continue;
            }
            const main =
                entry.deviceType === 'builtin-limiter' ? (node.namedNodes?.comp ?? node.nodes?.[0]) : node.nodes?.[0];
            if (main && typeof main === 'object') {
                nodes.push(main);
            }
            const twin = node.namedNodes?.[COMPRESSOR_AUTO_MAKEUP_TWIN_NODE];
            if (twin && typeof twin === 'object') {
                nodes.push(twin);
            }
        }
    }
    return nodes;
}

export function hasActiveDynamicsCompressorDevice(tracks: readonly TrackWithDevices[]): boolean {
    return tracks.some((track) =>
        track.devices.some((device) => !device.bypassed && DYNAMICS_COMPRESSOR_TYPE_SET.has(device.type))
    );
}

export function resolveDynamicsWarmupFrameCount({
    tracks,
    sampleRate,
    roomFrames,
}: {
    tracks: readonly TrackWithDevices[];
    sampleRate: number;
    roomFrames: number;
}): number {
    if (roomFrames <= 0 || !hasActiveDynamicsCompressorDevice(tracks)) {
        return 0;
    }
    return Math.min(Math.round(DYNAMICS_COMPRESSOR_WARMUP_SECONDS * sampleRate), roomFrames);
}

/**
 * Restore each dynamics compressor's configured attack and release at
 * `warmupSeconds`. Call this BEFORE `scheduleTrackClips` so beat-0 automation
 * lanes on `comp-attack`, `comp-release`, or `lim-release` overwrite the
 * static restore when `compensationDelay === warmupSeconds`.
 */
export function scheduleDynamicsWarmupRestore(
    deviceEntriesByTrack: ReadonlyMap<string, readonly WarmupDeviceEntry[]>,
    warmupSeconds: number
): void {
    for (const comp of collectDynamicsCompressorNodes(deviceEntriesByTrack)) {
        if (isWarmupParam(comp.attack)) {
            comp.attack.setValueAtTime(comp.attack.value, warmupSeconds);
        }
        if (isWarmupParam(comp.release)) {
            comp.release.setValueAtTime(comp.release.value, warmupSeconds);
        }
    }
}

/**
 * Prime each dynamics compressor with `attack = 1, release = 0` at `t = 0` so
 * Blink's internal detector settles rapidly across `[0, warmupSeconds)`. Call
 * this AFTER `scheduleTrackClips` so it overwrites any beat-0 automation seed
 * re-anchored at `t = 0`.
 */
export function scheduleDynamicsWarmupAttackRelease(
    deviceEntriesByTrack: ReadonlyMap<string, readonly WarmupDeviceEntry[]>
): void {
    for (const comp of collectDynamicsCompressorNodes(deviceEntriesByTrack)) {
        if (isWarmupParam(comp.attack)) {
            comp.attack.setValueAtTime(1, 0);
        }
        if (isWarmupParam(comp.release)) {
            comp.release.setValueAtTime(0, 0);
        }
    }
}
