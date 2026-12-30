/** Pure music-theory helpers used by MIDI pattern templates; no state, no I/O. */

import {
    type KeyName,
    type ScaleType,
    type PatternNote,
    type PatternTemplate,
    type GenerationParams,
    type PatternFilters,
    KEY_SEMITONES,
    SCALE_INTERVALS,
} from '../models/MidiPatternType';

export function getScalePitches(key: KeyName, scale: ScaleType, low = 36, high = 96): number[] {
    const root = KEY_SEMITONES[key] ?? 0;
    const intervals = SCALE_INTERVALS[scale];
    const pitches: number[] = [];
    for (let midi = low; midi <= high; midi++) {
        if (intervals.includes((midi - root + 120) % 12)) {
            pitches.push(midi);
        }
    }
    return pitches;
}

export function snapToScale(pitch: number, scalePitches: number[]): number {
    let best = scalePitches[0]!;
    for (const sp of scalePitches) {
        if (Math.abs(sp - pitch) < Math.abs(best - pitch)) {
            best = sp;
        }
    }
    return best;
}

/**
 * Count distinct scale tones within one octave of a pre-computed
 * `scalePitches` array (diatonic = 7, pentatonic = 5, blues = 6, etc.).
 */
function detectNotesPerOctave(scalePitches: number[]): number {
    if (scalePitches.length === 0) {
        return 1;
    }
    const first = scalePitches[0]!;
    let count = 0;
    for (const pitch of scalePitches) {
        if (pitch - first >= 12) {
            break;
        }
        count++;
    }
    return count === 0 ? scalePitches.length : count;
}

/** Build a chord from 0-indexed scale degrees at a beat. */
export function chordFromDegrees(
    degrees: number[],
    scalePitches: number[],
    octaveBase: number,
    beat: number,
    dur: number,
    vel = 80
): PatternNote[] {
    if (scalePitches.length === 0) {
        return [];
    }
    const notesPerOctave = detectNotesPerOctave(scalePitches);
    return degrees.map((deg) => {
        const absoluteDegree = deg + octaveBase;
        // Wrap scale degrees by octave instead of clamping to the top pitch, so
        // a chord near the top of the range climbs into the next octave rather
        // than collapsing onto the highest scale tone.
        const octavesFromBase = Math.floor(absoluteDegree / notesPerOctave);
        const degreeInOctave = ((absoluteDegree % notesPerOctave) + notesPerOctave) % notesPerOctave;
        const pitch = scalePitches[degreeInOctave]! + 12 * octavesFromBase;
        return { pitch, velocity: vel, startBeat: beat, durationBeats: dur };
    });
}

export function resolveTemplateScale(template: PatternTemplate, params: GenerationParams): ScaleType {
    return template.scaleOverride ?? params.scale;
}

export function filterTemplates(templates: PatternTemplate[], filters: PatternFilters): PatternTemplate[] {
    return templates.filter((time) => {
        if (filters.category && time.category !== filters.category) {
            return false;
        }
        if (filters.genres && !filters.genres.some((g) => time.genres.includes(g))) {
            return false;
        }
        if (filters.tags && !filters.tags.some((tag) => time.tags.includes(tag))) {
            return false;
        }
        if (filters.query) {
            const query = filters.query.toLowerCase();
            const haystack = [time.name, time.description, ...time.tags, ...time.genres].join(' ').toLowerCase();
            if (!haystack.includes(query)) {
                return false;
            }
        }
        return true;
    });
}
