/**
 * The chord qualities a chord event may carry, in the order a provider is shown them. The MIDI owner's
 * interval table must hold exactly these keys (it is typed against this list), and the schema the
 * provider sees and the AI bridge read the list from here, because the bridge is a transformer that may
 * not import a use-case barrel and the Command kernel imports no core domain.
 */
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

/** The shortest chord a track holds, in beats; shorter values are refused, not clamped. */
export const MIN_CHORD_DURATION_BEATS = 0.25;

/** How long a chord added without a stated duration lasts, in beats. */
export const DEFAULT_CHORD_DURATION_BEATS = 4;
