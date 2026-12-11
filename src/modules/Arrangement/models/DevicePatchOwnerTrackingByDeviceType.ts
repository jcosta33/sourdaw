import { type BuiltinDeviceType, resolveBuiltinDeviceType } from '#/utils/builtinDeviceTypes';

/**
 * Whether device history tracks a device's patch owner by its document object.
 *
 * A tracked device's removal records the owner incarnation it retires, its
 * restoration must create a new one, and a chain reorder rebinds each moved
 * owner, so live state keyed by that object follows the device through undo
 * and redo. Exhaustive over the vocabulary, so a new built-in id fails to
 * compile here until someone decides whether its history tracks the owner
 * (ADR 0063). Only `grinder` itself is tracked.
 */
const DEVICE_PATCH_OWNER_TRACKING_BY_DEVICE_TYPE: { readonly [Type in BuiltinDeviceType]: boolean } = {
    'builtin-eq': false,
    'builtin-compressor': false,
    'builtin-reverb': false,
    'builtin-delay': false,
    'builtin-gain': false,
    'builtin-sidechain-compressor': false,
    'builtin-chorus': false,
    'builtin-phaser': false,
    'builtin-distortion': false,
    'builtin-limiter': false,
    'builtin-flanger': false,
    'builtin-tremolo': false,
    'builtin-bitcrusher': false,
    'builtin-filter': false,
    'builtin-autopan': false,
    'builtin-convolution-reverb': false,
    'builtin-stereo-widener': false,
    'builtin-deesser': false,
    'builtin-lufs-meter': false,
    'builtin-synth': false,
    'builtin-synth-mellotron': false,
    'builtin-synth-strings': false,
    'builtin-synth-808bass': false,
    'builtin-synth-brass': false,
    'builtin-drum-kit': false,
    'builtin-drum-machine-808': false,
    'builtin-drum-machine-analog': false,
    'builtin-drum-machine-electronic': false,
    'builtin-drum-machine-acoustic': false,
    fermenter: false,
    toaster: false,
    levain: false,
    'builtin-crumbs': false,
    'grand-boule': false,
    gluten: false,
    crust: false,
    bacteria: false,
    grinder: true,
    proof: false,
    'dutch-oven': false,
    'native-scoring': false,
    knead: false,
    'transient-shaper': false,
    yeast: false,
    'drum-kit': false,
    synth: false,
};

/**
 * Whether history tracks this device type's patch owner. The type is read raw
 * from the project document, so an absent, non-string or non-built-in value is
 * not tracked.
 */
export function tracksDevicePatchOwner(deviceType: unknown): boolean {
    if (typeof deviceType !== 'string') {
        return false;
    }
    const builtinType = resolveBuiltinDeviceType(deviceType);
    return builtinType !== null && DEVICE_PATCH_OWNER_TRACKING_BY_DEVICE_TYPE[builtinType];
}
