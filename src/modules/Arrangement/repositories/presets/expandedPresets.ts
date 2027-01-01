/**
 * Expanded factory presets — additional 100+ presets for effects and instruments.
 * These are merged into FACTORY_PRESETS at module load time.
 */
import { type SoundPreset } from '../../models/SoundPreset';

import { EXPANDED_CHAINS_CREATIVE_PRESETS } from './expandedFx/chainsCreativePresets';
import { EXPANDED_EQ_DYNAMICS_PRESETS } from './expandedFx/eqDynamicsPresets';
import { EXPANDED_MODULATION_DISTORTION_PRESETS } from './expandedFx/modulationDistortionPresets';
import { EXPANDED_REVERB_DELAY_PRESETS } from './expandedFx/reverbDelayPresets';

// ── Effect-Only Presets (audio track chains) ─────────────────────────────

export const EXPANDED_FX_PRESETS: SoundPreset[] = [
    ...EXPANDED_EQ_DYNAMICS_PRESETS,
    ...EXPANDED_REVERB_DELAY_PRESETS,
    ...EXPANDED_MODULATION_DISTORTION_PRESETS,
    ...EXPANDED_CHAINS_CREATIVE_PRESETS,
];

export { EXPANDED_SYNTH_PRESETS } from './expandedSynthPresets';
