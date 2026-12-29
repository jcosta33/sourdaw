import { BUILTIN_EFFECT_DESCRIPTORS_GUIDANCE_DYNAMICS } from './BuiltinEffectDescriptorsGuidanceDynamics';
import { BUILTIN_EFFECT_DESCRIPTORS_GUIDANCE_TIME_AND_SPACE } from './BuiltinEffectDescriptorsGuidanceTimeAndSpace';
import { BUILTIN_EFFECT_DESCRIPTORS_GUIDANCE_TONE } from './BuiltinEffectDescriptorsGuidanceTone';

/**
 * Per-parameter guidance declarations for the built-in effect descriptors
 * (EQ, Compressor, Reverb, Delay, and the rest of the stock device catalog).
 *
 * This module owns only the guidance data, never descriptor parameter shape.
 * The table is split by device family so each family's declarations stay under
 * the repository's max-lines ceiling. A new built-in device's guidance goes in
 * the table for its family.
 */
export const BUILTIN_EFFECT_DESCRIPTORS_GUIDANCE = [
    ...BUILTIN_EFFECT_DESCRIPTORS_GUIDANCE_DYNAMICS,
    ...BUILTIN_EFFECT_DESCRIPTORS_GUIDANCE_TONE,
    ...BUILTIN_EFFECT_DESCRIPTORS_GUIDANCE_TIME_AND_SPACE,
];
