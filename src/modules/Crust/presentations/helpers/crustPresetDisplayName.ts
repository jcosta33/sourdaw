import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../models/CrustPatch';
import { encodeCrustPresetParameters } from '../../useCases/crustParamBridge/encodeCrustPresetParameters';
import { CRUST_PRESETS } from '../../useCases/crustPresets';

/** Listening switches: they change what is monitored, not the sound a preset stands for. */
const MONITORING_KEYS: ReadonlySet<string> = new Set(['deltaListen', 'unityGain']);

function namedPatch(name: string): CrustPatch | undefined {
    if (name === DEFAULT_CRUST_PATCH.name) {
        return DEFAULT_CRUST_PATCH;
    }

    return CRUST_PRESETS.find((preset) => preset.patch.name === name)?.patch;
}

function stillSoundsLike(patch: CrustPatch, reference: CrustPatch): boolean {
    const current = encodeCrustPresetParameters(patch);
    const expected = encodeCrustPresetParameters(reference);
    if (patch.streamingPreset !== reference.streamingPreset || current === null || expected === null) {
        return false;
    }

    // With dither off the engine reads no output bit depth.
    const unheard = patch.dither === 'off' ? 'outputBitDepth' : null;

    return Object.entries(expected).every(
        ([key, value]) => MONITORING_KEYS.has(key) || key === unheard || current[key] === value
    );
}

/** The saved preset name while the settings still match that preset, and "Custom" once they don't. */
export function crustPresetDisplayName(patch: CrustPatch): string {
    const reference = namedPatch(patch.name);
    if (reference === undefined || stillSoundsLike(patch, reference)) {
        return patch.name;
    }

    return 'Custom';
}
