import { type ArticulationType } from '../../models/LevainPatch';

/** The class that sets a part's colour, which the knob rings, seats and row marks inside it take. */
export const LEVAIN_PART_CLASS_NAMES = {
    main: '[--part-color:var(--color-device-levain)]',
    held: '[--part-color:var(--color-levain-held)]',
    plucked: '[--part-color:var(--color-levain-pluck)]',
    shape: '[--part-color:var(--color-levain-shape)]',
} as const;

/** The knob ring's colour: the part it stands in, or Levain's own. */
export const LEVAIN_PART_ARC_COLOR = 'var(--part-color, var(--color-device-levain))';

type Stroke = 'short' | 'held' | 'plucked';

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
    short: 'main',
    held: 'held',
    plucked: 'plucked',
};

export function articulationPartClassName(articulation: ArticulationType): string {
    return LEVAIN_PART_CLASS_NAMES[PART_BY_STROKE[STROKE_BY_ARTICULATION[articulation]]];
}
