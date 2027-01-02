/**
 * Parameters that set other parameters along with them: the engine derives the
 * others when it receives the one, so a project that saves only the one saves a
 * different sound from the one that was heard.
 */

import { type BuiltinDeviceType, resolveBuiltinDeviceType } from '#/utils/builtinDeviceTypes';

type LinkedLaw = (value: number) => Readonly<Record<string, number>>;

/** The parameters of one device type that set others, each with its law. */
type LinkedLaws = ReadonlyMap<string, LinkedLaw>;

/**
 * Gluten's Amount, as `GlutenEngine::set_param("amount")` computes it. The
 * ratio is not limited here: the engine and the panel each limit it for the
 * Diode.
 */
function glutenAmount(value: number): Readonly<Record<string, number>> {
    const amount = Math.min(100, Math.max(0, value));
    return { threshold: (-500 - 35 * amount) / 100, ratio: (200 + 6 * amount) / 100 };
}

/**
 * Gluten's VCA Type presets the Color the engine writes along with it: Ideal
 * keeps it at 0, THAT 2181 at 0.003 and DBX 202 at 0.008. The engine truncates
 * the position to a type before choosing the preset.
 */
function glutenVcaType(value: number): Readonly<Record<string, number>> {
    const type = Math.min(2, Math.max(0, Math.trunc(value)));
    if (type === 0) {
        return { vcaCharacter: 0 };
    }
    if (type === 1) {
        return { vcaCharacter: 0.003 };
    }
    return { vcaCharacter: 0.008 };
}

/**
 * Crust's Style picks the algorithm its engine runs: Transparent, Punchy, and
 * Wall for Loud. The engine truncates the position to a style before choosing.
 */
function crustStyle(value: number): Readonly<Record<string, number>> {
    const style = Math.trunc(value);
    if (style === 1) {
        return { algorithm: 1 };
    }
    if (style === 2) {
        return { algorithm: 7 };
    }
    return { algorithm: 0 };
}

/** Exhaustive over the vocabulary, so a new built-in device has to say what it sets along. */
const LINKED_LAWS_BY_DEVICE_TYPE: { readonly [Type in BuiltinDeviceType]: LinkedLaws | null } = {
    'builtin-eq': null,
    'builtin-compressor': null,
    'builtin-reverb': null,
    'builtin-delay': null,
    'builtin-gain': null,
    'builtin-sidechain-compressor': null,
    'builtin-chorus': null,
    'builtin-phaser': null,
    'builtin-distortion': null,
    'builtin-limiter': null,
    'builtin-flanger': null,
    'builtin-tremolo': null,
    'builtin-bitcrusher': null,
    'builtin-filter': null,
    'builtin-autopan': null,
    'builtin-convolution-reverb': null,
    'builtin-stereo-widener': null,
    'builtin-deesser': null,
    'builtin-lufs-meter': null,
    'builtin-synth': null,
    'builtin-synth-mellotron': null,
    'builtin-synth-strings': null,
    'builtin-synth-808bass': null,
    'builtin-synth-brass': null,
    'builtin-drum-kit': null,
    'builtin-drum-machine-808': null,
    'builtin-drum-machine-analog': null,
    'builtin-drum-machine-electronic': null,
    'builtin-drum-machine-acoustic': null,
    fermenter: null,
    toaster: null,
    levain: null,
    'builtin-crumbs': null,
    'grand-boule': null,
    gluten: new Map([
        ['amount', glutenAmount],
        ['vcaType', glutenVcaType],
    ]),
    crust: new Map([['style', crustStyle]]),
    bacteria: null,
    grinder: null,
    proof: null,
    'dutch-oven': null,
    'native-scoring': null,
    knead: null,
    'transient-shaper': null,
    yeast: null,
    'drum-kit': null,
    synth: null,
};

function linkedLawsOf(deviceType: string): LinkedLaws | null {
    const builtinType = resolveBuiltinDeviceType(deviceType);
    if (builtinType === null) {
        return null;
    }
    return LINKED_LAWS_BY_DEVICE_TYPE[builtinType];
}

/**
 * What an engine holds for `paramId` when a project saves no value for it: the
 * one a saved parameter sets along, or nothing when no saved parameter sets it.
 */
export function derivedDeviceParameterValue(
    deviceType: string,
    paramId: string,
    savedValues: Readonly<Record<string, number>>
): number | undefined {
    for (const [sourceId, law] of linkedLawsOf(deviceType) ?? []) {
        const source = savedValues[sourceId];
        const derived = source === undefined ? undefined : law(source)[paramId];
        if (derived !== undefined) {
            return derived;
        }
    }
    return undefined;
}

/** The values `paramId` sets along with itself at `value`, in the order an engine takes them after it. */
export function linkedDeviceParameterValues(
    deviceType: string,
    paramId: string,
    value: number
): Readonly<Record<string, number>> {
    return linkedLawsOf(deviceType)?.get(paramId)?.(value) ?? {};
}
