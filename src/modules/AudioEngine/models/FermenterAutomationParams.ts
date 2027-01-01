/**
 * Offline automation ordinals for the Fermenter. The scheduled path deliberately
 * bypasses the WASM string bridge: the worklet posts `{paramId, segments}` and
 * Rust indexes `AUTOMATION_PARAM_NAMES` positionally.
 * The two sides use different spellings by design (`oscLevel`/`osc_level`,
 * `lfoPitchAmount`/`mod_lfo_to_pitch`), so their only contract is **ordinal
 * agreement**, and no compiler in either language checks it.
 *
 * Every ordinal here is pinned by tests: each derives the Rust name from the key
 * beside it through `mapFermenterParamToDspParam` — the same translation the
 * live write path uses — and asserts that driving the ordinal through the
 * shipped wasm renders identically to driving that name, with a probe that
 * actually moves the engine so the comparison cannot pass by both arms doing
 * nothing. The table must stay **dense 0..n-1**, which is what lets a consumer
 * read its length as the exclusive upper bound of the ordinal space, and **in
 * step with `AUTOMATION_PARAM_NAMES`**; adding a key here needs the matching
 * Rust entry and a wasm rebuild.
 *
 * ## Why this lives apart from `FermenterNode`
 *
 * Two layers need this table and they may not import each other: the engine
 * builds the `paramAutomation` message, and the AudioWorklet processor must
 * reject any ordinal Rust would silently ignore. A worklet cannot import the
 * engine layer, so the worklet's guard has to be *derived* from this table
 * rather than restate its bound: a restated literal went one short when a
 * parameter was added, and every offline waveform automation message for it
 * was dropped before reaching the engine. A pure model both sides may import
 * is the only place that makes the count *derived* rather than restated.
 *
 * ## Why 104 and not 105
 *
 * The Fermenter descriptor declares **105** automatable parameters. Every one is
 * here except one, and that exclusion is a measurement rather than a
 * preference: **the engine renders no difference between any two values of
 * it**, so a per-parameter guard for it could not fail, and a binding that
 * cannot be guarded is a claim with nothing behind it.
 *
 *  - **`activeLayer`** writes no DSP state. `MasterSynth::set_param`
 *    reads it only to pick which layer *subsequent* parameter writes land on,
 *    and `note_on_with_channel` and `render_layers` both iterate
 *    `layers[..num_active_layers]` without consulting it. Binding it would
 *    additionally make every other lane's destination depend on the order the
 *    offline schedules happen to sit in `_paramAutomation`.
 *
 * The expensive setters are `additive_tilt`, `additive_odd` and
 * `additive_partials`, which loop 16 voices and recompute 64 partial
 * amplitudes per voice through `powf`/`log2`: 100-160x the cheap class. Even
 * so, moving 102 schedules in one quantum costs ~13.8 us against the 2.667 ms
 * budget (0.52%), and `_applyParamAutomation` skips a schedule whose
 * interpolated value has not changed, so a parked lane costs nothing. The last
 * two ordinals, `portamentoMode` and `grainPanSpread`, are plain field writes on
 * `Layer`, which is the cheap class.
 */
export const FERMENTER_AUTOMATION_PARAM_IDS: Readonly<Record<string, number>> = {
    oscLevel: 0,
    filterCutoff: 1,
    filterResonance: 2,
    lfoRate: 3,
    lfoFilterAmount: 4,
    lfoPitchAmount: 5,
    filterEnvAmount: 6,
    msegToFilter: 7,
    unisonSpread: 8,
    fmLevel2: 9,
    fmFeedback: 10,
    noiseLevel: 11,
    grainDensity: 12,
    grainSize: 13,
    grainSpray: 14,
    oscWaveform: 15,
    oscEngine: 16,
    oscCoarse: 17,
    oscFine: 18,
    pulseWidth: 19,
    unisonVoices: 20,
    unisonDetune: 21,
    noiseColor: 22,
    oscDrift: 23,
    warpMode: 24,
    warpAmount: 25,
    audioModRate: 26,
    audioModDepth: 27,
    audioModTarget: 28,
    additivePartials: 29,
    additiveTilt: 30,
    additiveOdd: 31,
    additiveInharm: 32,
    ksDamping: 33,
    ksBrightness: 34,
    grainPosition: 35,
    grainPitchVar: 36,
    samplerMode: 37,
    samplerStart: 38,
    samplerEnd: 39,
    voiceDrive: 40,
    filterModel: 41,
    filterMode: 42,
    filterDrive: 43,
    filterKeytrack: 44,
    fmAlgorithm: 45,
    fmRatio1: 46,
    fmRatio2: 47,
    fmRatio3: 48,
    fmRatio4: 49,
    fmLevel1: 50,
    fmLevel3: 51,
    fmLevel4: 52,
    fmModAmount: 53,
    ampAttack: 54,
    ampDecay: 55,
    ampSustain: 56,
    ampRelease: 57,
    filterAttack: 58,
    filterDecay: 59,
    filterSustain: 60,
    filterRelease: 61,
    lfoShape: 62,
    seqRate: 63,
    seqToPitch: 64,
    portamentoTime: 65,
    reverbType: 66,
    reverbMix: 67,
    reverbDecay: 68,
    eqLowFreq: 69,
    eqLowGain: 70,
    eqLowQ: 71,
    eqMidFreq: 72,
    eqMidGain: 73,
    eqMidQ: 74,
    eqHighFreq: 75,
    eqHighGain: 76,
    eqHighQ: 77,
    delayTime: 78,
    delayFeedback: 79,
    delayMix: 80,
    chorusRate: 81,
    chorusDepth: 82,
    chorusMix: 83,
    phaserRate: 84,
    phaserDepth: 85,
    phaserMix: 86,
    distDrive: 87,
    distTone: 88,
    distMix: 89,
    compThreshold: 90,
    compRatio: 91,
    compAttack: 92,
    compRelease: 93,
    compMix: 94,
    stereoWidth: 95,
    numLayers: 96,
    layerLevel: 97,
    layerPan: 98,
    chaosAmount: 99,
    chaosSpeed: 100,
    masterGain: 101,
    portamentoMode: 102,
    grainPanSpread: 103,
};
