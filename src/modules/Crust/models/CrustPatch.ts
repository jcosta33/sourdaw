/**
 * Crust — limiter/saturator patch model.
 * Patch shape and defaults. The flat DeviceParameter descriptor lives in the
 * Arrangement module (models/PluginDescriptors/CrustDescriptor.ts).
 */

export type CrustAlgorithm = 'transparent' | 'punchy' | 'dynamic' | 'allround' | 'aggressive' | 'bus' | 'safe' | 'wall';

export type CrustSatAlgorithm = 'soft' | 'hard' | 'tape' | 'tube' | 'fold';

export type CrustMultiBand = 'wideband' | '3band' | '5band';

export type CrustStereoMode = 'stereo' | 'ms';

export type CrustDither = 'off' | 'tpdf16' | 'tpdf24' | 'powr1' | 'powr2' | 'powr3';

/**
 * Output word length implied by a dither mode, matching `DitherKind::implied_bit_depth`
 * in `crates/daw-dsp/src/crust/params.rs`. Returns `null` when `outputBitDepth` is selectable.
 */
export function impliedCrustDitherBitDepth(dither: CrustDither): 16 | 24 | null {
    if (dither === 'tpdf16') {
        return 16;
    }
    if (dither === 'tpdf24') {
        return 24;
    }
    return null;
}

/** Effective output word length for a dither mode without mutating stored `outputBitDepth`. */
export function effectiveCrustOutputBitDepth(
    dither: CrustDither,
    outputBitDepth: CrustPatch['outputBitDepth']
): CrustPatch['outputBitDepth'] {
    return impliedCrustDitherBitDepth(dither) ?? outputBitDepth;
}

export type CrustScrollSpeed = 'slow' | 'normal' | 'fast';

/** A newer or malformed project chunk is displayed at Play without reinterpretation. */
export function crustDisclosureLevelFromState(
    state: { version: number; data: { [key: string]: unknown } } | undefined
): 1 | 2 | 3 | 4 | 5 {
    if (state?.version !== 1) {
        return 1;
    }
    switch (state.data.disclosureTier) {
        case 'shape':
            return 2;
        case 'build':
            return 3;
        case 'route':
            return 4;
        case 'lab':
            return 5;
        default:
            return 1;
    }
}

/**
 * The oversampling factors the engine distinguishes, ascending.
 *
 * One list, because it had been three: the panel offered `[1, 4, 8, 16, 32]`,
 * this type spelled the same five out, and the preset spec kept its own copy —
 * so 2x, which `crates/daw-dsp/src/crust/oversample.rs` has always built a
 * stage for, was unreachable from every surface in the product. The panel row,
 * the patch type and the preset guard now all read this.
 *
 * The Arrangement descriptor declares the same set a second time
 * (`PluginDescriptors/CrustDescriptor.ts` — models do not cross module
 * boundaries, so that duplication is deliberate); `CrustPatch.spec.ts` holds
 * the two to each other.
 */
export const CRUST_OVERSAMPLE_FACTORS = [1, 2, 4, 8, 16, 32] as const;

export type CrustOversampleFactor = (typeof CRUST_OVERSAMPLE_FACTORS)[number];

/**
 * `value` as a declared factor, or `null` if it is not one.
 *
 * A membership narrowing and nothing more — deliberately *not* a second copy of
 * the resolution law. Which factor an out-of-set value becomes is declared once,
 * on the Arrangement descriptor, and asked of `quantiseDeviceParameterValue`;
 * this only turns that answer back into `CrustOversampleFactor`, which a model
 * can do without reaching across a module boundary.
 *
 * `null` means the descriptor's declared set and this list have diverged, which
 * `CrustPatch.spec.ts` makes impossible by driving the law across the whole
 * declared range and asserting every answer is a member. Callers therefore
 * treat `null` as "leave the value alone" rather than inventing a replacement
 * for it: the spec is what reports the divergence, not a silent substitution at
 * load time.
 */
export function asCrustOversampleFactor(value: number): CrustOversampleFactor | null {
    return CRUST_OVERSAMPLE_FACTORS.find((factor) => factor === value) ?? null;
}

export const CRUST_STREAMING_PRESET_IDS = [
    'spotify',
    'youtube',
    'tidal',
    'amazon',
    'ebu_r128',
    'atsc_a85',
    'cd_master',
    'club_dance',
    'hifi',
    'custom',
] as const;

export type CrustStreamingPreset = (typeof CRUST_STREAMING_PRESET_IDS)[number];

export function isCrustStreamingPreset(value: unknown): value is CrustStreamingPreset {
    return typeof value === 'string' && (CRUST_STREAMING_PRESET_IDS as readonly string[]).includes(value);
}

export type CrustPresetMetadataSnapshot = {
    presetName: string | null;
    streamingPreset: CrustStreamingPreset | null;
};

/** Reads preset display name and loudness target from a version-1 device state chunk; ignores unknown versions or invalid values. */
export function crustPresetMetadataFromState(
    state: { version: number; data: { [key: string]: unknown } } | undefined
): CrustPresetMetadataSnapshot {
    if (state?.version !== 1) {
        return { presetName: null, streamingPreset: null };
    }
    const rawName = state.data.presetName;
    const rawTarget = state.data.streamingPreset;
    return {
        presetName: typeof rawName === 'string' && rawName.trim().length > 0 ? rawName : null,
        streamingPreset: isCrustStreamingPreset(rawTarget) ? rawTarget : null,
    };
}

/**
 * Applies preset metadata to a version-1 device state chunk while preserving unrelated keys.
 * Returns `deviceState: null` when deleting metadata leaves the chunk empty.
 */
export function applyCrustPresetMetadataToDeviceState<TValue>(
    prior: { version: number; data: { [key: string]: TValue } } | null,
    metadata: CrustPresetMetadataSnapshot
):
    | { status: 'unsupported-version' }
    | { status: 'ok'; deviceState: { version: number; data: { [key: string]: TValue | string } } | null } {
    if (prior && prior.version !== 1) {
        return { status: 'unsupported-version' };
    }
    const nextData: { [key: string]: TValue | string } = {};
    if (prior) {
        for (const [key, value] of Object.entries(prior.data)) {
            if (key !== 'presetName' && key !== 'streamingPreset') {
                nextData[key] = value;
            }
        }
    }
    if (metadata.presetName !== null) {
        nextData.presetName = metadata.presetName;
    }
    if (metadata.streamingPreset !== null) {
        nextData.streamingPreset = metadata.streamingPreset;
    }
    if (Object.keys(nextData).length === 0) {
        return { status: 'ok', deviceState: null };
    }
    return { status: 'ok', deviceState: { version: 1, data: nextData } };
}

export type CrustPatch = {
    name: string;

    // Level 1 — PLAY
    gain: number; // 0 – 18 dB (input gain / "push" control)
    ceiling: number; // -6 to 0 dBTP
    style: 'transparent' | 'punchy' | 'loud'; // L1 simplification

    // Level 2 — SHAPE
    algorithm: CrustAlgorithm;
    lookahead: number; // 0 – 10 ms
    attack: number; // 0 – 100 ms (0 = auto)
    release: number; // 0 – 1000 ms (0 = auto)
    attackAuto: boolean;
    releaseAuto: boolean;
    channelLinkTransient: number; // 0 – 100 %
    channelLinkRelease: number; // 0 – 100 %
    truePeak: boolean;
    oversampling: CrustOversampleFactor;

    // Level 3 — BUILD
    satEnabled: boolean;
    satAlgorithm: CrustSatAlgorithm;
    satDrive: number; // 0 – 18 dB
    satMix: number; // 0 – 100 %
    deltaListen: boolean;
    unityGain: boolean;

    // Level 4 — ROUTE
    multiBand: CrustMultiBand;
    crossover1: number; // Hz (default 80)
    crossover2: number; // Hz (default 2000)
    scHpfEnabled: boolean;
    scHpfFreq: number; // 20 – 200 Hz
    stereoMode: CrustStereoMode;
    dither: CrustDither;
    outputBitDepth: 16 | 24 | 32;

    // Level 5 — LAB
    // (curve data handled in UI state, not serialised here)

    // UI
    uiLevel: 1 | 2 | 3 | 4 | 5;
    scrollSpeed: CrustScrollSpeed;
    streamingPreset: CrustStreamingPreset;
};

export const DEFAULT_CRUST_PATCH: CrustPatch = {
    name: 'Init',
    gain: 0,
    ceiling: -0.3,
    style: 'transparent',
    algorithm: 'transparent',
    lookahead: 2,
    attack: 0,
    release: 0,
    attackAuto: true,
    releaseAuto: true,
    channelLinkTransient: 100,
    channelLinkRelease: 100,
    truePeak: true,
    oversampling: 4,
    satEnabled: false,
    satAlgorithm: 'soft',
    satDrive: 0,
    satMix: 0,
    deltaListen: false,
    unityGain: false,
    multiBand: 'wideband',
    crossover1: 80,
    crossover2: 2000,
    scHpfEnabled: false,
    scHpfFreq: 60,
    stereoMode: 'stereo',
    dither: 'off',
    outputBitDepth: 24,
    uiLevel: 1,
    scrollSpeed: 'normal',
    streamingPreset: 'spotify',
};
