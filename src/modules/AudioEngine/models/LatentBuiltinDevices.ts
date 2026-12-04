import { isDeviceReleaseAdmitted } from '#/infra/release/deviceReleaseAdmission';
import { resolveNativeDspDeviceType } from '#/utils/nativeDspDeviceTypes';

/**
 * The built-in devices whose latency is a function of their parameters and the
 * sample rate, read from the engine itself: each worklet engine's
 * `get_latency_samples()` (Proof Chamber: `get_latency()`).
 *
 * An offline render takes each one's figure from a throwaway engine it builds
 * at the render's rate and replays the device's saved parameters into
 * (`repositories/deviceLatency/`), never from the live device's last report,
 * which is stale while the device loads or before its queued parameters land.
 * The render's own instance answers the same question after its setup, and the
 * render refuses when the two differ.
 */
export const LATENT_BUILTIN_DEVICE_TYPES = [
    'grinder',
    'gluten',
    'crust',
    'bacteria',
    'proof',
    'knead',
    'dutch-oven',
] as const;

export type LatentBuiltinDeviceType = (typeof LATENT_BUILTIN_DEVICE_TYPES)[number];

const LATENT_TYPES = new Set<string>(LATENT_BUILTIN_DEVICE_TYPES);

function isLatentType(deviceType: string): deviceType is LatentBuiltinDeviceType {
    return LATENT_TYPES.has(deviceType);
}

/**
 * The latent type an offline render builds for `deviceType`, or `null` when it
 * builds none: another type, or one withheld from this build, which renders
 * through a silent stand-in that delays nothing.
 */
export function resolveLatentBuiltinDeviceType(deviceType: string): LatentBuiltinDeviceType | null {
    const canonical = resolveNativeDspDeviceType(deviceType);
    if (canonical === null || !isLatentType(canonical) || !isDeviceReleaseAdmitted(deviceType)) {
        return null;
    }
    return canonical;
}
