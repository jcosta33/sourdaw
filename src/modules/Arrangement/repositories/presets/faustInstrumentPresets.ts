/**
 * Factory presets for Faust-based instruments.
 *
 * Each preset uses the actual Faust module ID as the device type
 * (e.g., 'faust-hammond-b3') so it compiles and runs through
 * the Faust AudioWorklet pipeline — not the basic builtin-synth.
 */

import { type SoundPreset } from '../../models/SoundPreset';

import { FAUST_ACID_SUPERSAW_PRESETS } from './faustInstruments/acidSupersawPresets';
import { FAUST_ADDITIONAL_BASS_PRESETS } from './faustInstruments/additionalBassPresets';
import { FAUST_HAMMOND_RHODES_PRESETS } from './faustInstruments/hammondRhodesPresets';
import { FAUST_MINIMOOG_FM_PRESETS } from './faustInstruments/minimoogFmPresets';
import { FAUST_MORPHING_ADDITIVE_PRESETS } from './faustInstruments/morphingAdditivePresets';
import { FAUST_PHYSICAL_MODEL_PRESETS } from './faustInstruments/physicalModelPresets';

export const FAUST_INSTRUMENT_PRESETS: SoundPreset[] = [
    ...FAUST_HAMMOND_RHODES_PRESETS,
    ...FAUST_MINIMOOG_FM_PRESETS,
    ...FAUST_ACID_SUPERSAW_PRESETS,
    ...FAUST_MORPHING_ADDITIVE_PRESETS,
    ...FAUST_PHYSICAL_MODEL_PRESETS,
    ...FAUST_ADDITIONAL_BASS_PRESETS,
];
