/**
 * The project-facing id for every Crust parameter this module authors.
 *
 * A panel control, a preset loader and a hydration field all spell the
 * camelCase id the Arrangement descriptor declares; the engine answers to a
 * snake_case name that a translation table maps each id to. Models constants
 * never cross module boundaries, so this table restates the camelCase half of
 * that weld for Crust's own authoring sites. Every id the engine translation
 * table knows is spelled here exactly once, and the only extras are store-only
 * keys; a parity test pins the two sets. A drifting id would red that test
 * instead of surfacing later as a control that writes a parameter the engine
 * silently ignores (`set_param` answers a name it does not know by doing
 * nothing).
 *
 * Order mirrors the engine's parameter-name table so a parity diff reads
 * line-for-line; the store-only ids follow at the end.
 */
export const CRUST_PARAM_IDS = {
    gain: 'gain',
    ceiling: 'ceiling',
    style: 'style',
    algorithm: 'algorithm',
    lookahead: 'lookahead',
    attack: 'attack',
    release: 'release',
    attackAuto: 'attackAuto',
    releaseAuto: 'releaseAuto',
    channelLinkTransient: 'channelLinkTransient',
    channelLinkRelease: 'channelLinkRelease',
    truePeak: 'truePeak',
    oversampling: 'oversampling',
    satEnabled: 'satEnabled',
    satAlgorithm: 'satAlgorithm',
    satDrive: 'satDrive',
    satMix: 'satMix',
    deltaListen: 'deltaListen',
    unityGain: 'unityGain',
    multiBand: 'multiBand',
    crossover1: 'crossover1',
    crossover2: 'crossover2',
    scHpfEnabled: 'scHpfEnabled',
    scHpfFreq: 'scHpfFreq',
    stereoMode: 'stereoMode',
    dither: 'dither',
    outputBitDepth: 'outputBitDepth',
    bypass: 'bypass',
    resetTruePeak: 'resetTruePeak',
    resetLoudness: 'resetLoudness',
    /** Store-only: persists the loudness-target menu choice; no engine encoding exists. */
    streamingPreset: 'streamingPreset',
} as const;

/** Any Crust parameter id a panel, preset, or hydration site can author. */
export type CrustParamId = keyof typeof CRUST_PARAM_IDS;
