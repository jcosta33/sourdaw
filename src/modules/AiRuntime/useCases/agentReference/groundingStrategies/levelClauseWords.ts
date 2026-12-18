/**
 * Verbs that carry a level whose own phrase follows the target: "make Drums 3 dB quieter". "Set" and the
 * other verbs that set any value are read by `isGenericDeviceIntent`, not here.
 */
export const LEVEL_CARRIER_VERBS: readonly string[] = ['make'];

/**
 * The verbs that open a clause setting a level outright: "set Vocals volume to 75%". Only the verbs a
 * track level request's intent resolves today: a head the intent never reads opens no scope to continue.
 */
export const ABSOLUTE_LEVEL_HEAD_VERBS: readonly string[] = ['set', 'make'];

/** The nouns that name a track's fader level in such a clause, limited to those the intent resolves. */
export const ABSOLUTE_LEVEL_HEAD_NOUNS: readonly string[] = ['volume', 'gain'];

/** The prepositions that join a level noun to the object it belongs to: "the volume on the Drums". */
export const LEVEL_NOUN_PREPOSITIONS: ReadonlySet<string> = new Set(['of', 'on', 'for']);

/**
 * The kinds of song section a request names a stretch of the song by, in normalized singular words:
 * "lower Drums in the chorus by 3 dB". A level clause naming one asks for that stretch, never the whole
 * fader, whether or not the project has such a section.
 */
export const SONG_SECTION_NOUNS: readonly string[] = [
    'intro',
    'verse',
    'prechorus',
    'chorus',
    'refrain',
    'hook',
    'bridge',
    'breakdown',
    'buildup',
    'drop',
    'interlude',
    'outro',
    'section',
];

/**
 * The words that name a device's own control or processing rather than a track's fader, in normalized
 * singular words: "put Drums threshold at -6 dB", "set Drums to -6 dB of gain reduction", "put Drums at
 * -6 dB on the high shelf", "set Drums to normalize at -6 dB". A level clause naming one is about that
 * control, never the fader. "Frequency" needs no entry: it is a word of a metric's name, which a level
 * clause refuses as well.
 */
export const DEVICE_CONTROL_WORDS: readonly string[] = [
    'threshold',
    'ratio',
    'attack',
    'release',
    'knee',
    'makeup',
    'reduction',
    'shelf',
    'filter',
    'cutoff',
    'resonance',
    'eq',
    'compress',
    'compressor',
    'compression',
    'limit',
    'limiter',
    'normalize',
    'normalise',
    'drive',
    'saturation',
    'decay',
    'feedback',
    'width',
    'wet',
    'dry',
];

/**
 * The words that qualify a level noun as an effect's or a routing's level rather than the fader's, in
 * normalized singular words: "lower the fx volume on Drums", "the delay level of Drums", "the sidechain
 * volume on Drums". A level noun they qualify names that effect or send level, whatever target its
 * preposition then attaches, so a level clause holding one never moves the track's fader. A track
 * written by such a word ("the FX volume" beside a track named FX) is a masked reference, never read
 * here.
 */
export const EFFECT_LEVEL_QUALIFIER_WORDS: readonly string[] = ['fx', 'effect', 'delay', 'reverb', 'sidechain'];
