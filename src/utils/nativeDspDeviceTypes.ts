import { type BuiltinDeviceType } from './builtinDeviceTypes';

/**
 * The canonical set of native-DSP device types, and the union derived from it:
 * the native subset of the built-in vocabulary.
 *
 * Device types are domain-free persisted wire ids, which is why this vocabulary
 * lives in utils; what each device does lives in the module that owns that
 * behaviour. Two places read this list and must agree on it exactly: the offline
 * factory list decides which types can be *built*; the composition root decides
 * which types must be *hydrated*.
 *
 * Keeping them welded is the point. A strategy-factory branch whose matcher list
 * omits its type leaves no factory claiming the type, so `createDevice` throws
 * and a frozen or bounced track renders silence while live playback is fine.
 *
 * Adding a native device means adding it here, which makes the hydration table
 * fail to compile until someone decides whether that device needs hydration.
 * That compile failure is the whole point: it converts "a device renders wrong
 * and someone eventually hears it" into "the build stops".
 */
export const NATIVE_DSP_DEVICE_TYPES = [
    'fermenter',
    'toaster',
    'levain',
    // The sampler/slicer. The only native type carrying the `builtin-` prefix,
    // which is why `createDeviceRegistry` has to exclude native ids from its
    // `builtin-` WebAudio arm — that arm is a prefix match registered first, and
    // it would otherwise claim Crumbs and refuse to build it.
    'builtin-crumbs',
    'grand-boule',
    'gluten',
    'crust',
    'bacteria',
    'grinder',
    'proof',
    // The ProofChamber reverb ships under its bakery name in device ids.
    'dutch-oven',
    // The Tuner, whose engine is the `scoring` crate.
    'native-scoring',
    'knead',
    'transient-shaper',
] as const satisfies readonly BuiltinDeviceType[];

export type NativeDspDeviceType = (typeof NATIVE_DSP_DEVICE_TYPES)[number];

/**
 * The wire value of every native-DSP device type, keyed by a symbolic name a
 * comparison site can spell. `Device.type` is an open `string`, so the raw
 * literals that compare against it have no type system keeping them honest —
 * a typo'd `'grand-boule'` compiles and silently never matches. Sites that
 * read `DEVICE_TYPE_IDS.grandBoule` cannot drift from the union the factories
 * and the hydration table share; the symbolic keys put completeness out of the
 * type system's reach, so keep every type represented here.
 */
export const DEVICE_TYPE_IDS = {
    fermenter: 'fermenter',
    toaster: 'toaster',
    levain: 'levain',
    builtinCrumbs: 'builtin-crumbs',
    grandBoule: 'grand-boule',
    gluten: 'gluten',
    crust: 'crust',
    bacteria: 'bacteria',
    grinder: 'grinder',
    proof: 'proof',
    dutchOven: 'dutch-oven',
    nativeScoring: 'native-scoring',
    knead: 'knead',
    transientShaper: 'transient-shaper',
} as const satisfies Record<string, NativeDspDeviceType>;

/**
 * Resolve a project's raw device-type string to its canonical native-DSP type,
 * or `null` when no native factory claims it.
 *
 * This mirrors the factory matchers rather than reimplementing them: every
 * factory's declared type must be one its own `matches` accepts, and this
 * resolver must agree with `isNativeDspDevice` on every canonical type.
 *
 * **The `knead` arm is not a typo.** `isKneadDevice` is the only matcher in the
 * set that case-folds (`deviceType.toLowerCase() === 'knead'`); the other ten are
 * exact equality. That asymmetry looks accidental, but it is live behaviour: a
 * project carrying `Knead` builds today. Reproducing it here keeps this resolver
 * faithful to what actually gets built. Do not "tidy" it into exact equality
 * without also changing the matcher, and do not case-fold the other ten to match
 * — that would make types build that currently do not.
 */
export function resolveNativeDspDeviceType(deviceType: string): NativeDspDeviceType | null {
    for (const candidate of NATIVE_DSP_DEVICE_TYPES) {
        if (deviceType === candidate) {
            return candidate;
        }
    }

    if (deviceType.toLowerCase() === 'knead') {
        return 'knead';
    }

    return null;
}
