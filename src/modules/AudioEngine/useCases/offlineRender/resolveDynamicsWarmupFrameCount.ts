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

function hasActiveDynamicsCompressorDevice(tracks: readonly TrackWithDevices[]): boolean {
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
