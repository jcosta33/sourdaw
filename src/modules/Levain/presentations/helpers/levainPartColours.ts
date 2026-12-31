import { type ArticulationType } from '../../models/LevainPatch';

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

/** Each sets `--part-color`, and is written in full so that the stylesheet gets built with it. */
const PART_CLASS_NAME_BY_STROKE: Record<Stroke, string> = {
    held: '[--part-color:var(--color-part-sage)]',
    short: '[--part-color:var(--color-device-levain)]',
    plucked: '[--part-color:var(--color-part-amber)]',
};

/** The colour of the family an articulation belongs to, by how it is played. */
export function articulationPartClassName(articulation: ArticulationType): string {
    return PART_CLASS_NAME_BY_STROKE[STROKE_BY_ARTICULATION[articulation]];
}
