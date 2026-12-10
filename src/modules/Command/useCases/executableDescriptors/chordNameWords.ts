export const CHORD_QUALITIES = [
    'major',
    'minor',
    'dim',
    'aug',
    'sus2',
    'sus4',
    '7',
    'maj7',
    'min7',
    'dim7',
    'aug7',
    '6',
    'min6',
    '9',
    'add9',
    'min9',
    '7sus4',
] as const;

export type ChordQualityName = (typeof CHORD_QUALITIES)[number];

/**
 * The words a request uses for each quality. A bare digit never names one, so a beat or a bar number
 * cannot ground a quality; where a phrase contains another ("minor 7" holds "minor") the longer one wins.
 */
export const CHORD_QUALITY_PHRASES = {
    major: ['major', 'maj'],
    minor: ['minor', 'min'],
    dim: ['diminished', 'dim'],
    aug: ['augmented', 'aug'],
    sus2: ['sus2', 'sus 2', 'suspended 2', 'suspended second'],
    sus4: ['sus4', 'sus 4', 'suspended 4', 'suspended fourth'],
    '7': ['dominant 7', 'dominant 7th', 'dominant seventh', 'dom7', 'dom 7'],
    maj7: ['maj7', 'maj 7', 'major 7', 'major 7th', 'major seventh'],
    min7: ['min7', 'min 7', 'minor 7', 'minor 7th', 'minor seventh'],
    dim7: ['dim7', 'dim 7', 'diminished 7', 'diminished 7th', 'diminished seventh'],
    aug7: ['aug7', 'aug 7', 'augmented 7', 'augmented 7th', 'augmented seventh'],
    '6': ['maj6', 'major 6', 'major 6th', 'major sixth', 'sixth'],
    min6: ['min6', 'min 6', 'minor 6', 'minor 6th', 'minor sixth'],
    '9': ['dom9', 'dominant 9', 'dominant 9th', 'dominant ninth', 'ninth'],
    add9: ['add9', 'add 9', 'add nine'],
    min9: ['min9', 'min 9', 'minor 9', 'minor 9th', 'minor ninth'],
    '7sus4': ['7sus4', '7 sus4', 'dominant 7 sus4', 'seven sus four'],
} as const satisfies Readonly<Record<ChordQualityName, readonly string[]>>;

/**
 * The spellings of each root pitch class, C = 0 through B = 11, indexed by pitch class. A spelling of
 * one or two characters is a note letter with its accidental and is matched in exactly this case, so
 * the "dB" of a level never reads as D flat and an article "a" never reads as the note A.
 */
export const PITCH_CLASS_NAMES = [
    ['C', 'B#', 'B♯', 'B sharp'],
    ['C#', 'Db', 'C♯', 'D♭', 'C sharp', 'D flat'],
    ['D'],
    ['D#', 'Eb', 'D♯', 'E♭', 'D sharp', 'E flat'],
    ['E', 'Fb', 'F♭', 'F flat'],
    ['F', 'E#', 'E♯', 'E sharp'],
    ['F#', 'Gb', 'F♯', 'G♭', 'F sharp', 'G flat'],
    ['G'],
    ['G#', 'Ab', 'G♯', 'A♭', 'G sharp', 'A flat'],
    ['A'],
    ['A#', 'Bb', 'A♯', 'B♭', 'A sharp', 'B flat'],
    ['B', 'Cb', 'C♭', 'C flat'],
] as const satisfies readonly (readonly string[])[];
