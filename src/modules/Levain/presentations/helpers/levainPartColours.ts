import { type ArticulationType } from '../../models/LevainPatch';

/**
 * The class that sets a part's colour, which the knob rings, seats and row marks inside it take. Each is written
 * in full so that the stylesheet gets built with it.
 */
export const LEVAIN_PART_CLASS_NAMES = {
    main: '[--part-color:var(--color-device-levain)]',
    held: '[--part-color:var(--color-part-sage)]',
    plucked: '[--part-color:var(--color-part-amber)]',
    shape: '[--part-color:var(--color-part-peach)]',
} as const;

/** The knob ring's colour: the part it stands in, or Levain's own. */
export const LEVAIN_PART_ARC_COLOR = 'var(--part-color, var(--color-device-levain))';

type Stroke = 'held' | 'short' | 'plucked';

const STROKE_BY_ARTICULATION: Record<ArticulationType, Stroke> = {
    sustain: 'held',
    'sustain-non-vib': 'held',
    'con-sordino': 'held',
    flautando: 'held',
    'sul-tasto': 'held',
    'sul-ponticello': 'held',
    harmonics: 'held',
    spiccato: 'short',
    staccato: 'short',
    staccatissimo: 'short',
    pizzicato: 'plucked',
    'bartok-pizz': 'plucked',
    'col-legno': 'short',
    tremolo: 'held',
    'trill-half': 'held',
    'trill-whole': 'held',
    legato: 'held',
    'legato-portamento': 'held',
    marcato: 'short',
    sforzando: 'short',
    'flutter-tongue': 'held',
    'muted-straight': 'held',
    'muted-cup': 'held',
    'muted-harmon': 'held',
    'muted-plunger': 'held',
    crescendo: 'held',
    decrescendo: 'held',
    runs: 'held',
};

const PART_BY_STROKE: Record<Stroke, keyof typeof LEVAIN_PART_CLASS_NAMES> = {
    held: 'held',
    short: 'main',
    plucked: 'plucked',
};

/** The colour of the family an articulation belongs to, by how it is played. */
export function articulationPartClassName(articulation: ArticulationType): string {
    return LEVAIN_PART_CLASS_NAMES[PART_BY_STROKE[STROKE_BY_ARTICULATION[articulation]]];
}
