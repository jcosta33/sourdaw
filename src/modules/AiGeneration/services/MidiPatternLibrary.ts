import { type PatternTemplate, type PatternFilters } from '../models/MidiPatternType';

import { bassPatterns } from './Patterns/BassPatterns';
import { chordPatterns } from './Patterns/ChordPatterns';
import { drumPatterns } from './Patterns/DrumPatterns';
import { melodyPatterns } from './Patterns/MelodyPatterns';
import { filterTemplates as filterTemplatesImpl } from './scaleTheory';

// This file owns the service-side aggregation; re-exports the type and helper
// surfaces so existing in-module consumers keep their import paths.
export {
    ALL_KEYS,
    SCALE_TYPES,
    SCALE_LABELS,
    KEY_SEMITONES,
    SCALE_INTERVALS,
    PATTERN_CATEGORIES,
    ALL_GENRES,
} from '../models/MidiPatternType';
export type {
    KeyName,
    ScaleType,
    PatternCategory,
    PatternGenre,
    PatternNote,
    GenerationParams,
    PatternTemplate,
    PatternFilters,
} from '../models/MidiPatternType';
export { getScalePitches, snapToScale, chordFromDegrees, resolveTemplateScale } from './scaleTheory';

export const PATTERN_TEMPLATES: PatternTemplate[] = [
    ...chordPatterns,
    ...bassPatterns,
    ...drumPatterns,
    ...melodyPatterns,
];

export function filterTemplates(filters: PatternFilters): PatternTemplate[] {
    return filterTemplatesImpl(PATTERN_TEMPLATES, filters);
}
