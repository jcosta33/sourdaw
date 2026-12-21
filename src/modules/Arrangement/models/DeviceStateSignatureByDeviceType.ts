import { type BuiltinDeviceType, resolveBuiltinDeviceType } from '#/utils/builtinDeviceTypes';

/**
 * How a frozen track signs a device's state chunk.
 *
 * - `grand-boule-projection` — the chunk is decoded to Grand Boule's canonical
 *   projection, because the offline render hydrates the device from it and an
 *   undecodable chunk hydrates as wholesale defaults.
 * - `bacteria-projection` — the chunk is decoded to the modulation-assignment
 *   table the render applies; sibling snapshot/export metadata is ignored. A
 *   chunk with no renderable table signs as an absent chunk.
 * - `raw` — the chunk hashes as stored (through `canonicalJson`).
 */
export type DeviceStateSignatureKind = 'grand-boule-projection' | 'bacteria-projection' | 'raw';

/**
 * The signature kind of every built-in device type. Exhaustive over the
 * vocabulary, so a new built-in id fails to compile here until someone decides
 * how its state chunk is signed (ADR 0063). Two base ids select a decoding
 * projection: `grand-boule` selects `grand-boule-projection` and `bacteria`
 * selects `bacteria-projection`. A generated variant family resolves to its
 * own base id, never to either row.
 */
const DEVICE_STATE_SIGNATURE_BY_DEVICE_TYPE: { readonly [Type in BuiltinDeviceType]: DeviceStateSignatureKind } = {
    'builtin-eq': 'raw',
    'builtin-compressor': 'raw',
    'builtin-reverb': 'raw',
    'builtin-delay': 'raw',
    'builtin-gain': 'raw',
    'builtin-sidechain-compressor': 'raw',
    'builtin-chorus': 'raw',
    'builtin-phaser': 'raw',
    'builtin-distortion': 'raw',
    'builtin-limiter': 'raw',
    'builtin-flanger': 'raw',
    'builtin-tremolo': 'raw',
    'builtin-bitcrusher': 'raw',
    'builtin-filter': 'raw',
    'builtin-autopan': 'raw',
    'builtin-convolution-reverb': 'raw',
    'builtin-stereo-widener': 'raw',
    'builtin-deesser': 'raw',
    'builtin-lufs-meter': 'raw',
    'builtin-synth': 'raw',
    'builtin-synth-mellotron': 'raw',
    'builtin-synth-strings': 'raw',
    'builtin-synth-808bass': 'raw',
    'builtin-synth-brass': 'raw',
    'builtin-drum-kit': 'raw',
    'builtin-drum-machine-808': 'raw',
    'builtin-drum-machine-analog': 'raw',
    'builtin-drum-machine-electronic': 'raw',
    'builtin-drum-machine-acoustic': 'raw',
    fermenter: 'raw',
    toaster: 'raw',
    levain: 'raw',
    'builtin-crumbs': 'raw',
    'grand-boule': 'grand-boule-projection',
    gluten: 'raw',
    crust: 'raw',
    bacteria: 'bacteria-projection',
    grinder: 'raw',
    proof: 'raw',
    'dutch-oven': 'raw',
    'native-scoring': 'raw',
    knead: 'raw',
    'transient-shaper': 'raw',
    yeast: 'raw',
    'drum-kit': 'raw',
    synth: 'raw',
};

/** How a device of this type signs its state chunk; a type outside the built-in vocabulary signs raw. */
export function deviceStateSignatureKind(deviceType: string): DeviceStateSignatureKind {
    const builtinType = resolveBuiltinDeviceType(deviceType);
    return builtinType === null ? 'raw' : DEVICE_STATE_SIGNATURE_BY_DEVICE_TYPE[builtinType];
}
