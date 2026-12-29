/** Single source of truth for the style identifiers generation algorithms accept. */

export type MelodyStyle = 'simple' | 'arpeggiated' | 'stepwise' | 'rhythmic' | 'ambient';

/**
 * Scale vocabulary for the melody-generation algorithm. Distinct from the
 * pattern-template `ScaleType`: the two describe different consumers and must
 * not be merged or cross-assigned.
 */
export type MelodyScaleType =
    | 'major'
    | 'minor'
    | 'pentatonic'
    | 'minor-pentatonic'
    | 'blues'
    | 'dorian'
    | 'mixolydian'
    | 'lydian'
    | 'phrygian'
    | 'locrian'
    | 'harmonic-minor'
    | 'melodic-minor'
    | 'whole-tone'
    | 'chromatic';

export type ChordProgressionStyle =
    | 'pop'
    | 'jazz'
    | 'classical'
    | 'edm'
    | 'blues'
    | 'rnb'
    | 'folk'
    | 'cinematic'
    | 'neo-soul'
    | 'gospel'
    | 'rock'
    | 'lofi';

export type ChordVoicing = 'close' | 'open' | 'spread' | 'power';

export type DrumPatternStyle =
    | 'four-on-floor'
    | 'breakbeat'
    | 'trap'
    | 'jazz'
    | 'latin'
    | 'rock'
    | 'dnb'
    | 'half-time'
    | 'blues'
    | 'reggae'
    | 'lofi'
    | 'house'
    | 'techno'
    | 'synthwave'
    | 'afrobeat'
    | 'metal'
    | 'punk';
