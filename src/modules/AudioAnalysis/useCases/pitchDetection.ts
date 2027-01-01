/**
 * Pitch detection backed by pitchy, using the McLeod Pitch Method (MPM) for
 * monophonic pitch detection.
 *
 * License: MIT (safe for commercial use).
 */

import { type PitchResult, type PitchTrackingOptions } from '../models/PitchTypes';

import { trackPitch } from './trackPitch';

/** Returns the most frequently occurring pitch across an audio buffer. */
export function detectDominantPitch(audioBufferId: string, options?: PitchTrackingOptions): PitchResult | null {
    const pitches = trackPitch(audioBufferId, options);
    if (pitches.length === 0) {
        return null;
    }

    const counts = new Map<number, number>();
    for (const param of pitches) {
        counts.set(param.midiPitch, (counts.get(param.midiPitch) ?? 0) + 1);
    }

    let maxCount = 0;
    let dominantMidi = 0;
    for (const [midi, count] of counts) {
        if (count > maxCount) {
            maxCount = count;
            dominantMidi = midi;
        }
    }

    // Return the representative sample with highest clarity
    return pitches
        .filter((param) => param.midiPitch === dominantMidi)
        .reduce((best, param) => (param.clarity > best.clarity ? param : best));
}
