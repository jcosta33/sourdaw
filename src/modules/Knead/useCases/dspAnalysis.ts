import { DEFAULT_NOTE_BLOB_TUNING } from '../models/KneadClipDefaults';
import { type NoteBlob } from '../stores/kneadStore';

import { updateTransientClipKneadState } from './updateTransientClipKneadState';

type PitchPoint = { cents: number; confidence: number; time: number };

// Fallback hop used only when a run is too short to observe a cadence.
const DEFAULT_HOP_SECONDS = 0.01;

/**
 * Estimates the analysis hop (seconds per frame) from a run's own
 * timestamps so the emitted interval covers the final frame's window
 * rather than ending one hop early. Uses the smallest positive gap, which
 * is the per-frame cadence even when a run bridges a voiced gap.
 */
function estimateHopSeconds(points: readonly PitchPoint[]): number {
    let hop = Infinity;
    for (let i = 1; i < points.length; i++) {
        const current = points[i];
        const previous = points[i - 1];
        if (current && previous) {
            const delta = current.time - previous.time;
            if (delta > 0 && delta < hop) {
                hop = delta;
            }
        }
    }
    return Number.isFinite(hop) ? hop : DEFAULT_HOP_SECONDS;
}

/**
 * Parses raw analysis frames from the Rust/WASM engine and converts them
 * into editable NoteBlobs.
 *
 * Aggressive Implementation:
 * - Contiguous voiced frames are grouped into "blobs".
 * - Unvoiced gaps up to MAX_GAP_FRAMES long are bridged unconditionally (no
 *   pitch comparison across the gap); a longer gap closes the current run.
 * - A bridged run is then split at note boundaries after the fact: a jump of
 *   one tempered semitone or more (>= PITCH_SPLIT_CENTS) between consecutive
 *   voiced frames starts a new blob (see finalizeBlob).
 * - Pitch center is calculated using confidence-weighted average.
 */
export function ingestDspAnalysis(
    clipId: string,
    frames: { time: number; f0: number | null; periodicity: number }[]
): void {
    const blobs: NoteBlob[] = [];
    const MIN_BLOB_FRAMES = 5;
    const MAX_GAP_FRAMES = 3;
    // A jump of one tempered semitone or more between consecutive voiced frames
    // marks a note boundary: it is a new pitch, not micro-pitch movement within
    // one note. The split test is `>=` so an exactly-one-semitone step counts.
    const PITCH_SPLIT_CENTS = 100;

    let currentPitchPoints: PitchPoint[] = [];
    let gapCounter = 0;

    function emitBlob(points: PitchPoint[]): void {
        if (points.length < MIN_BLOB_FRAMES) {
            return;
        }

        // Confidence-weighted average for pitch center
        let totalWeightedCents = 0;
        let totalConfidence = 0;
        for (const pt of points) {
            totalWeightedCents += pt.cents * pt.confidence;
            totalConfidence += pt.confidence;
        }

        // Guard against a zero (or negative) confidence sum: dividing by it
        // would yield NaN and poison pitchCenterCents. A run with no voiced
        // confidence has no meaningful pitch center, so drop it.
        if (totalConfidence <= 0) {
            return;
        }

        const first = points[0];
        const last = points[points.length - 1];
        if (!first || !last) {
            return;
        }

        const avgCents = Math.round(totalWeightedCents / totalConfidence);
        const startTime = first.time;
        // The last frame covers a full hop of audio, so its interval ends one
        // hop after its timestamp. Ending at the timestamp itself would
        // deactivate a hop early at the tail of the blob.
        const endTime = last.time + estimateHopSeconds(points);

        blobs.push({
            id: crypto.randomUUID(),
            startTime,
            endTime,
            pitchCenterCents: avgCents,
            originalPitchCenterCents: avgCents,
            pitchCurveCents: points.map((param) => Math.round(param.cents - avgCents)),
            voicedConfidence: totalConfidence / points.length,
            ...DEFAULT_NOTE_BLOB_TUNING,
        });
    }

    function finalizeBlob() {
        // Split the run at note boundaries: a jump of one tempered semitone or
        // more between consecutive voiced frames is a new note, not a single
        // retunable region. Without this, a run spanning two pitches (possibly
        // bridged through a gap) would average to a pitch between them and the
        // worklet would apply one uniform shift across what were two notes.
        let segmentStart = 0;
        for (let i = 1; i < currentPitchPoints.length; i++) {
            const current = currentPitchPoints[i];
            const previous = currentPitchPoints[i - 1];
            if (current && previous) {
                const jump = Math.abs(current.cents - previous.cents);
                if (jump >= PITCH_SPLIT_CENTS) {
                    emitBlob(currentPitchPoints.slice(segmentStart, i));
                    segmentStart = i;
                }
            }
        }
        emitBlob(currentPitchPoints.slice(segmentStart));

        currentPitchPoints = [];
        gapCounter = 0;
    }

    for (const frame of frames) {
        if (frame.f0 !== null && frame.periodicity > 0.6) {
            const midiNote = 69 + 12 * Math.log2(frame.f0 / 440);
            currentPitchPoints.push({
                cents: midiNote * 100,
                confidence: frame.periodicity,
                time: frame.time,
            });
            gapCounter = 0;
        } else if (currentPitchPoints.length > 0) {
            gapCounter++;
            if (gapCounter > MAX_GAP_FRAMES) {
                finalizeBlob();
            }
        }
    }

    finalizeBlob();

    // These blobs are derived from the clip's audio, not chosen by the musician,
    // so they take the transient path: Knead store only, never the clip's
    // persisted `kneadState`. Analysis fires the moment a clip is selected in
    // pitch mode; persisting here would author project state nobody chose (#2557).
    updateTransientClipKneadState(clipId, (state) => ({ ...state, blobs }));
}
