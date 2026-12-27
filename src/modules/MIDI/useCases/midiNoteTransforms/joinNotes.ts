import { PITCH_BEND_MAX, PITCH_BEND_MIN } from '#/utils/midiData';

import {
    MIDI_EXPRESSION_DIMENSIONS,
    type MidiCC,
    type MidiExpressionDimension,
    type MidiExpressionPoint,
    type MidiNote,
    type MidiNoteExpression,
    type MidiPitchBend,
} from '../../models/MidiNote';
import { SAME_BEAT_TOLERANCE } from '../../models/SameBeatTolerance';
import { midiStore } from '../../stores/midiStore';
import { createStoredBendRangeReader } from '../midiClipData/createStoredBendRangeReader';
import { updateNotesForClip } from '../midiNoteCrud/updateNotesForClip';

type ClipPitchBend = {
    value: number;
    rangeSemitones: number;
};

type ClipPitchBendLookup = (beat: number, noteChannel: number | undefined) => ClipPitchBend | undefined;

function clampPitchBend(rawValue: number): number {
    if (!Number.isFinite(rawValue)) {
        return 0;
    }
    return Math.max(PITCH_BEND_MIN, Math.min(PITCH_BEND_MAX, rawValue));
}

function createClipPitchBendLookup(
    pitchBends: readonly MidiPitchBend[],
    controlChanges: readonly MidiCC[]
): ClipPitchBendLookup {
    if (pitchBends.length === 0) {
        return () => undefined;
    }
    const sortedBends = [...pitchBends].sort((left, right) => left.beat - right.beat);
    const readRange = createStoredBendRangeReader(controlChanges);

    return (beat, noteChannel) => {
        let active: MidiPitchBend | undefined;
        for (const bend of sortedBends) {
            if (bend.beat > beat + SAME_BEAT_TOLERANCE) {
                break;
            }
            if (!bend.channelScoped || noteChannel === undefined || bend.channel === noteChannel) {
                active = bend;
            }
        }
        if (!active) {
            return undefined;
        }
        return {
            value: clampPitchBend(active.value),
            rangeSemitones: readRange(active.channel, active.beat),
        };
    };
}

function scalePitchBend(value: number, sourceRangeSemitones: number, targetRangeSemitones: number): number {
    if (targetRangeSemitones === 0) {
        return 0;
    }
    if (sourceRangeSemitones === targetRangeSemitones) {
        return clampPitchBend(value);
    }
    return clampPitchBend((value * sourceRangeSemitones) / targetRangeSemitones);
}

function scaleJoinedValue(
    note: MidiNote,
    dimension: MidiExpressionDimension,
    value: number,
    bendRange?: number
): number {
    if (dimension === 'pitchBend' && bendRange !== undefined) {
        return scalePitchBend(value, note.pitchBendRangeSemitones ?? 48, bendRange);
    }
    return value;
}

function neutralValue(dimension: MidiExpressionDimension): number {
    return dimension === 'slide' ? 64 : 0;
}

type JoinedOnsetContext = {
    note: MidiNote;
    first: MidiNote;
    dimension: MidiExpressionDimension;
    priorEvents: readonly MidiExpressionPoint[];
    duration: number;
    bendRange?: number;
    clipBend?: ClipPitchBend;
};

function joinedUnbentPitchBendOnset(context: JoinedOnsetContext, offsetBeats: number): MidiExpressionPoint | undefined {
    const { note, first, priorEvents, bendRange, clipBend } = context;
    if (first.pitchBend === undefined && priorEvents.length === 0) {
        return undefined;
    }
    let value: number;
    if (clipBend !== undefined && bendRange !== undefined) {
        value = scalePitchBend(clipBend.value, clipBend.rangeSemitones, bendRange);
    } else {
        value = scaleJoinedValue(note, 'pitchBend', 0, bendRange);
    }
    const previousValue =
        priorEvents.at(-1)?.value ?? scaleJoinedValue(first, 'pitchBend', first.pitchBend ?? 0, bendRange);
    if (previousValue === value) {
        return undefined;
    }
    return { offsetBeats, value };
}

function joinedOnsetEvent(context: JoinedOnsetContext): MidiExpressionPoint | undefined {
    const { note, first, dimension, priorEvents, duration, bendRange } = context;
    const offsetBeats = note.startBeat - first.startBeat;
    if (offsetBeats <= 0 || offsetBeats >= duration) {
        return undefined;
    }
    if (dimension === 'pitchBend' && note.pitchBend === undefined) {
        return joinedUnbentPitchBendOnset(context, offsetBeats);
    }
    const value = scaleJoinedValue(note, dimension, note[dimension] ?? neutralValue(dimension), bendRange);
    const previousValue =
        priorEvents.at(-1)?.value ??
        scaleJoinedValue(first, dimension, first[dimension] ?? neutralValue(dimension), bendRange);
    if (note[dimension] === undefined && previousValue === value) {
        return undefined;
    }
    return { offsetBeats, value };
}

type JoinedCurveContext = {
    notes: readonly MidiNote[];
    dimension: MidiExpressionDimension;
    duration: number;
    bendRange?: number;
    clipBendByNoteIndex: readonly (ClipPitchBend | undefined)[];
};

function appendNoteCurvePoints(
    events: MidiExpressionPoint[],
    note: MidiNote,
    first: MidiNote,
    dimension: MidiExpressionDimension,
    nextStart: number,
    duration: number,
    bendRange?: number
): void {
    const points = note.expression?.[dimension];
    if (!points) {
        return;
    }
    for (const point of points) {
        const absoluteBeat = note.startBeat + point.offsetBeats;
        // With tolerated overlap, the later note owns the expression
        // from its start. With a gap, the earlier value holds.
        if (absoluteBeat >= nextStart) {
            continue;
        }
        const offsetBeats = absoluteBeat - first.startBeat;
        if (offsetBeats <= 0 || offsetBeats >= duration) {
            continue;
        }
        events.push({ offsetBeats, value: scaleJoinedValue(note, dimension, point.value, bendRange) });
    }
}

function deduplicateSortedCurve(events: MidiExpressionPoint[]): MidiExpressionPoint[] {
    // Re-basing can round neighbours onto one offset; the later value wins.
    const curve: MidiExpressionPoint[] = [];
    for (const point of events.sort((a, b) => a.offsetBeats - b.offsetBeats)) {
        const previous = curve.at(-1);
        if (previous && previous.offsetBeats >= point.offsetBeats) {
            curve[curve.length - 1] = point;
        } else {
            curve.push(point);
        }
    }
    return curve;
}

function joinedDimensionCurve(context: JoinedCurveContext): MidiExpressionPoint[] {
    const { notes, dimension, duration, bendRange, clipBendByNoteIndex } = context;
    const first = notes[0];
    if (!first) {
        return [];
    }
    const events: MidiExpressionPoint[] = [];
    for (let index = 0; index < notes.length; index += 1) {
        const note = notes[index];
        if (!note) {
            continue;
        }
        const nextStart = notes[index + 1]?.startBeat ?? Infinity;
        if (index > 0) {
            const clipBend = dimension === 'pitchBend' ? clipBendByNoteIndex[index] : undefined;
            const onset = joinedOnsetEvent({
                note,
                first,
                dimension,
                priorEvents: events,
                duration,
                bendRange,
                clipBend,
            });
            if (onset) {
                events.push(onset);
            }
        }
        appendNoteCurvePoints(events, note, first, dimension, nextStart, duration, bendRange);
    }
    return deduplicateSortedCurve(events);
}

function noteHasOwnBend(note: MidiNote): boolean {
    return note.pitchBend !== undefined || (note.expression?.pitchBend?.length ?? 0) > 0;
}

function resolveJoinedClipBends(
    notes: readonly MidiNote[],
    readClipBendAt: ClipPitchBendLookup
): { bendRange: number; clipBendByNoteIndex: Array<ClipPitchBend | undefined> } {
    let bendRange = Math.max(...notes.map((note) => note.pitchBendRangeSemitones ?? 48));
    const clipBendByNoteIndex: Array<ClipPitchBend | undefined> = [];
    const first = notes[0];
    let hadPriorOwnBend = first !== undefined && noteHasOwnBend(first);
    for (let index = 1; index < notes.length; index += 1) {
        const note = notes[index];
        if (!note) {
            continue;
        }
        if (note.pitchBend === undefined && hadPriorOwnBend) {
            const clipBend = readClipBendAt(note.startBeat, note.channel);
            clipBendByNoteIndex[index] = clipBend;
            if (clipBend !== undefined && clipBend.value !== 0) {
                bendRange = Math.max(bendRange, clipBend.rangeSemitones);
            }
        }
        hadPriorOwnBend ||= noteHasOwnBend(note);
    }
    return { bendRange, clipBendByNoteIndex };
}

function joinedExpression(
    notes: readonly MidiNote[],
    duration: number,
    readClipBendAt: ClipPitchBendLookup
): Pick<MidiNote, MidiExpressionDimension | 'expression' | 'pitchBendRangeSemitones'> {
    const first = notes[0];
    if (!first) {
        return {};
    }
    const result: Pick<MidiNote, MidiExpressionDimension | 'expression' | 'pitchBendRangeSemitones'> = {};
    const expression: MidiNoteExpression = {};
    const hasBend = notes.some(noteHasOwnBend);
    const resolvedBends = hasBend ? resolveJoinedClipBends(notes, readClipBendAt) : undefined;
    const bendRange = resolvedBends?.bendRange;
    const clipBendByNoteIndex = resolvedBends?.clipBendByNoteIndex ?? [];
    if (bendRange !== undefined) {
        result.pitchBendRangeSemitones = bendRange;
    }

    for (const dimension of MIDI_EXPRESSION_DIMENSIONS) {
        if (first[dimension] !== undefined) {
            result[dimension] = scaleJoinedValue(first, dimension, first[dimension], bendRange);
        }
        const curve = joinedDimensionCurve({ notes, dimension, duration, bendRange, clipBendByNoteIndex });
        if (curve.length > 0) {
            expression[dimension] = curve;
        }
    }
    if (Object.keys(expression).length > 0) {
        result.expression = expression;
    }
    return result;
}

/**
 * Merges adjacent selected notes on the same pitch into single notes (R-A6).
 *
 * Two notes are considered adjacent when the gap between the end of the first and
 * the start of the next is within a musically-meaningful tolerance — an eighth of
 * `gridSize`. A fixed sub-millibeat tolerance silently failed to merge notes after
 * humanize / quantize(strength<1), which leave residual timing jitter far larger
 * than 0.001 beats yet still perceptually adjacent. Velocity takes the first note's
 * value. Non-adjacent notes or notes on different pitches within the selection are
 * left unchanged.
 *
 * `gridSize` defaults to one beat (a quarter note in 4/4) when the caller has no
 * grid context.
 */
export function joinNotes(clipId: string, selectedIds: string[], gridSize: number = 1): void {
    if (selectedIds.length < 2) {
        return;
    }
    const idSet = new Set(selectedIds);
    const pitchBends = midiStore.value?.pitchBendByClipId[clipId] ?? [];
    const controlChanges = midiStore.value?.ccByClipId[clipId] ?? [];
    const readClipBendAt = createClipPitchBendLookup(pitchBends, controlChanges);

    // Tolerate gaps up to an eighth of the grid: large enough to absorb humanize /
    // partial-quantize jitter, small enough not to swallow a genuine rest.
    const adjacencyTolerance = Math.abs(gridSize) / 8;

    updateNotesForClip(clipId, (notes) => {
        const selected = notes.filter((node) => idSet.has(node.id));

        // Group by pitch
        const byPitch = new Map<number, MidiNote[]>();
        for (const note of selected) {
            const group = byPitch.get(note.pitch) ?? [];
            group.push(note);
            byPitch.set(note.pitch, group);
        }

        const toRemove = new Set<string>();
        const toAdd: MidiNote[] = [];

        for (const [, group] of byPitch) {
            const sorted = [...group].sort((alpha, b) => alpha.startBeat - b.startBeat);

            let index = 0;
            while (index < sorted.length) {
                let jIndex = index;
                // Extend the run while notes are adjacent (end of j meets start of j+1).
                // A next note starting on the same beat is a simultaneous stack, not a
                // continuation; joining it would discard one note's values (#4860).
                while (
                    jIndex + 1 < sorted.length &&
                    sorted[jIndex + 1]!.startBeat > sorted[jIndex]!.startBeat &&
                    Math.abs(sorted[jIndex]!.startBeat + sorted[jIndex]!.duration - sorted[jIndex + 1]!.startBeat) <=
                        adjacencyTolerance
                ) {
                    jIndex++;
                }

                if (jIndex > index) {
                    // Merge notes i..j into one
                    const first = sorted[index]!;
                    const joined = sorted.slice(index, jIndex + 1);
                    const duration =
                        Math.max(...joined.map((note) => note.startBeat + note.duration)) - first.startBeat;
                    const { expression: _originalExpression, ...base } = first;
                    toAdd.push({
                        ...base,
                        duration,
                        ...joinedExpression(joined, duration, readClipBendAt),
                    });
                    for (let kIndex = index; kIndex <= jIndex; kIndex++) {
                        toRemove.add(sorted[kIndex]!.id);
                    }
                }
                index = jIndex + 1;
            }
        }

        if (toRemove.size === 0) {
            return notes;
        }

        return [...notes.filter((node) => !toRemove.has(node.id)), ...toAdd];
    });
}
