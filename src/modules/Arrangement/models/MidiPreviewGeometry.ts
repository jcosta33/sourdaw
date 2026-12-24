import { countClipLoopPasses } from '#/utils/clipLoopProjection';

import {
    forEachMidiNoteRect,
    type InlineMidiFrame,
    type InlineMidiTimingClip,
    type MidiNoteLayout,
    type MidiNoteRectStyle,
    type MidiPitchWindow,
    resolveMidiNoteLayout,
    resolveMidiRowHeight,
    resolveMidiRowTop,
    visitMidiNoteRect,
} from './InlineMidiGeometry';
import { type ClipRenderModel } from './TimelineRenderModel';

/**
 * How a closed clip previews its notes. Notes of one pitch too close together to tell apart are
 * drawn as one flat band, which blends into separate notes as the zoom opens them up. A drum
 * clip's notes stand on the bottom of the note area, as tall as they are hard. The inline editor
 * and the hit test place every note by pitch and do not come through here.
 *
 * Everything that decides the picture comes from the notes, the clip's timing and the zoom. The
 * view only limits which loop passes are walked, so scrolling never changes how a run looks.
 */

type PreviewClip = InlineMidiTimingClip & Pick<ClipRenderModel, 'midiNotes' | 'drumNotes'>;

const MAX_VELOCITY = 127;
/** The shortest a drum note is drawn, so the softest hit still shows. */
const MIN_DRUM_NOTE_HEIGHT_CSS_PX = 3;

/** How tall a drum note of this velocity stands. `shortest` is in the frame's units. */
const resolveDrumNoteHeight = (frame: InlineMidiFrame, shortest: number, velocity: number): number =>
    Math.min(frame.contentHeight, Math.max(shortest, (velocity / MAX_VELOCITY) * frame.contentHeight));

/** Note starts closer than this, in CSS pixels, form a run. */
const CROWDED_GAP_CSS_PX = 2.5;
/** At this mean gap only the band and any long notes are drawn; one pixel above it only the notes. */
const BAND_ONLY_GAP_CSS_PX = 1.5;
const BAND_STRENGTH = 0.2;
/** A drum band is as strong as the share of the gap its bars would cover, up to this. */
const MAX_DRUM_BAND_STRENGTH = 0.76;
/** Starts closer than this are one onset, not two crowded ones. */
const SAME_ONSET_BEATS = 1e-6;
const PITCH_COUNT = 128;
/** The most loop cycles one pitch walks, the same as the pass cap of `forEachMidiNoteRect`. */
const MAX_WALKED_CYCLES = 4096;

type Note = PreviewClip['midiNotes'][number];

/**
 * A note placed in the loop: it starts `start` beats into the clip on its first pass, which is
 * `phase` beats into loop cycle `cycle`. A clip that draws one pass has one cycle.
 */
type Onset = { note: Note; start: number; phase: number; cycle: number };

type SortedOnsets = { loopLength: number; offset: number; onsets: readonly Onset[] };

type Clip = { duration: number; loopLength: number; lastPass: number; cssPixelsPerBeat: number };

export type MidiPreviewStyle = Pick<MidiNoteRectStyle, 'pixelScale' | 'visibleBeats'>;

/** `strength` multiplies the clip's alpha. */
type ShapeVisitor = (x: number, y: number, width: number, height: number, strength: number) => void;

const sortedByNotes = new WeakMap<PreviewClip['midiNotes'], SortedOnsets>();

/** The mean crowded gap of each pitch in CSS pixels, 0 when it has none. Refilled by every call. */
const crowdedGapByPitch = new Float64Array(PITCH_COUNT);

function sortOnsets(notes: PreviewClip['midiNotes'], loopLength: number, offset: number): readonly Onset[] {
    const cached = sortedByNotes.get(notes);
    if (cached && cached.loopLength === loopLength && cached.offset === offset) {
        return cached.onsets;
    }
    const onsets = notes.map((note) => {
        const start = note.startBeat - offset;
        const cycle = loopLength > 0 ? Math.floor(start / loopLength) : 0;
        return { note, start, cycle, phase: start - cycle * loopLength };
    });
    onsets.sort(
        (first, second) =>
            first.note.pitch - second.note.pitch ||
            first.phase - second.phase ||
            second.note.duration - first.note.duration
    );
    sortedByNotes.set(notes, { loopLength, offset, onsets });
    return onsets;
}

function isDrawn({ duration }: Clip, note: Note, relStart: number): boolean {
    return relStart < duration && relStart + note.duration > 0;
}

/** A note long enough to tell apart inside a run blends in over the pixel above the crowded gap. */
function noteLengthStrength({ cssPixelsPerBeat }: Clip, duration: number): number {
    return Math.min(Math.max(duration * cssPixelsPerBeat - CROWDED_GAP_CSS_PX, 0), 1);
}

/** Measures one pitch, `onsets[from]` up to `onsets[to]`: its crowded gaps, any open gap and its longest note. */
function measurePitch(clip: Clip, onsets: readonly Onset[], from: number, to: number) {
    let sum = 0;
    let count = 0;
    let open = false;
    let longest = 0;
    let previous = Number.NaN;
    let firstPhase = Number.NaN;
    const addGap = (beats: number): void => {
        const pixels = beats * clip.cssPixelsPerBeat;
        if (pixels >= CROWDED_GAP_CSS_PX) {
            open = true;
        } else if (beats > SAME_ONSET_BEATS) {
            sum += pixels;
            count += 1;
        }
    };
    for (let index = from; index < to; index++) {
        const onset = onsets[index]!;
        if (clip.loopLength === 0 && !isDrawn(clip, onset.note, onset.start)) {
            continue;
        }
        longest = Math.max(longest, onset.note.duration);
        if (Number.isNaN(previous)) {
            firstPhase = onset.phase;
        } else {
            addGap(onset.phase - previous);
        }
        previous = onset.phase;
    }
    // The gap from the last note into the next pass.
    if (clip.loopLength > 0) {
        addGap(firstPhase + clip.loopLength - previous);
    }
    return { meanGap: count === 0 ? 0 : sum / count, open, longest };
}

/**
 * Draws one note where its pitch row puts it, or standing on the bottom for a drum clip, which
 * passes its shortest note height. A clip whose notes sit on pitch rows passes 0.
 */
function visitNoteShape(
    frame: InlineMidiFrame,
    shortestDrumNote: number,
    note: Note,
    x: number,
    y: number,
    width: number,
    height: number,
    strength: number,
    visit: ShapeVisitor
): void {
    if (shortestDrumNote === 0) {
        visit(x, y, width, height, strength);
        return;
    }
    const bar = resolveDrumNoteHeight(frame, shortestDrumNote, note.velocity);
    visit(x, frame.contentTop + frame.contentHeight - bar, width, bar, strength);
}

type Pitch = {
    clip: Clip;
    layout: MidiNoteLayout;
    onsets: readonly Onset[];
    from: number;
    to: number;
    meanGap: number;
    longest: number;
    shortestDrumNote: number;
    band: Band;
    visit: ShapeVisitor;
};

/** How a pitch's bands look: the height a drum band stands at, and how strong a band is drawn. */
type Band = { drumHeight: number; strength: number };

const MELODIC_BAND: Band = { drumHeight: 0, strength: BAND_STRENGTH };

/**
 * A drum pitch's band takes the mean height of its notes, and the share of the mean gap their bars
 * cover. Both come from the notes `measurePitch` measures, so scrolling does not change them.
 */
function measureDrumBand(
    clip: Clip,
    onsets: readonly Onset[],
    from: number,
    to: number,
    frame: InlineMidiFrame,
    shortestDrumNote: number,
    narrowestBarCssPx: number,
    meanGap: number
): Band {
    let heights = 0;
    let barWidths = 0;
    let count = 0;
    for (let index = from; index < to; index++) {
        const onset = onsets[index]!;
        if (clip.loopLength === 0 && !isDrawn(clip, onset.note, onset.start)) {
            continue;
        }
        heights += resolveDrumNoteHeight(frame, shortestDrumNote, onset.note.velocity);
        barWidths += Math.max(onset.note.duration * clip.cssPixelsPerBeat, narrowestBarCssPx);
        count += 1;
    }
    return {
        drumHeight: heights / count,
        strength: Math.min(barWidths / count / meanGap, MAX_DRUM_BAND_STRENGTH),
    };
}

/** One flat shape from a run's first start to its last start plus the mean gap. */
function visitBand(pitch: Pitch, noteStrength: number, runStart: number, lastStart: number): void {
    const { clip, layout, meanGap, band, visit } = pitch;
    const { frame } = layout;
    const end = Math.min(clip.duration, lastStart + meanGap / clip.cssPixelsPerBeat);
    const left = frame.x + (Math.max(0, runStart) / clip.duration) * frame.width;
    const right = frame.x + (end / clip.duration) * frame.width;
    let top = resolveMidiRowTop(layout, pitch.onsets[pitch.from]!.note.pitch);
    let foot = top + resolveMidiRowHeight(layout);
    if (pitch.shortestDrumNote > 0) {
        foot = frame.contentTop + frame.contentHeight;
        top = foot - band.drumHeight;
    }
    visit(left, top, right - left, foot - top, band.strength * (1 - noteStrength));
}

/**
 * A pitch whose every gap is crowded, seen too close for its notes to show at all, is one band from
 * its first start to its last. Found without walking the passes, however many there are.
 */
function visitSolidLoop(pitch: Pitch): void {
    const { clip, onsets, from, to } = pitch;
    let first = Infinity;
    let last = -Infinity;
    for (let index = from; index < to; index++) {
        const { note, start } = onsets[index]!;
        const firstPass = Math.max(0, Math.floor(-(start + note.duration) / clip.loopLength) + 1);
        const lastPass = Math.min(clip.lastPass, Math.ceil((clip.duration - start) / clip.loopLength) - 1);
        if (firstPass > lastPass) {
            continue;
        }
        first = Math.min(first, start + firstPass * clip.loopLength);
        last = Math.max(last, start + lastPass * clip.loopLength);
    }
    if (first <= last) {
        visitBand(pitch, 0, first, last);
    }
}

/** Walks one pitch's starts in order, drawing lone notes as they are and each run as a run. */
function visitRuns(pitch: Pitch, noteStrength: number, visibleBeats: MidiPreviewStyle['visibleBeats']): void {
    const { clip, layout, onsets, from, to, visit } = pitch;
    let firstCycle = 0;
    let lastCycle = 0;
    if (clip.loopLength > 0) {
        firstCycle = Infinity;
        lastCycle = -Infinity;
        for (let index = from; index < to; index++) {
            firstCycle = Math.min(firstCycle, onsets[index]!.cycle);
            lastCycle = Math.max(lastCycle, onsets[index]!.cycle + clip.lastPass);
        }
        if (visibleBeats) {
            // Two cycles beyond the view, so a run crossing an edge of it is whole where it shows.
            const viewFirst = Math.floor(visibleBeats.from / clip.loopLength) - 2;
            const reachFirst = Math.floor((visibleBeats.from - pitch.longest) / clip.loopLength) - 2;
            lastCycle = Math.min(lastCycle, Math.floor(visibleBeats.to / clip.loopLength) + 2);
            // Reaching back for long notes only spends what the view leaves of the cap.
            const budgetFirst = lastCycle - MAX_WALKED_CYCLES + 1;
            firstCycle = Math.max(firstCycle, Math.min(viewFirst, Math.max(reachFirst, budgetFirst)));
        }
        lastCycle = Math.min(lastCycle, firstCycle + MAX_WALKED_CYCLES - 1);
    }

    const drawNote = (note: Note, relStart: number, strength: number): void => {
        visitMidiNoteRect(layout, note, relStart, (_note, x, y, width, height) => {
            visitNoteShape(layout.frame, pitch.shortestDrumNote, note, x, y, width, height, strength, visit);
        });
    };

    let held: Note | null = null;
    let heldStart = 0;
    let joinedBefore = false;
    let runStart = 0;
    /** Draws the held note, now that it is known whether the next one joins it. */
    const release = (joinedAfter: boolean): void => {
        if (!held) {
            return;
        }
        if (!joinedBefore && !joinedAfter) {
            drawNote(held, heldStart, 1);
            return;
        }
        if (!joinedBefore) {
            runStart = heldStart;
        }
        const strength = Math.max(noteStrength, noteLengthStrength(clip, held.duration));
        if (strength > 0) {
            drawNote(held, heldStart, strength);
        }
        if (!joinedAfter) {
            visitBand(pitch, noteStrength, runStart, heldStart);
        }
    };

    for (let cycle = firstCycle; cycle <= lastCycle; cycle++) {
        for (let index = from; index < to; index++) {
            const onset = onsets[index]!;
            const pass = cycle - onset.cycle;
            if (pass < 0 || pass > clip.lastPass) {
                continue;
            }
            const relStart = onset.start + pass * clip.loopLength;
            if (!isDrawn(clip, onset.note, relStart)) {
                continue;
            }
            if (held && relStart - heldStart <= SAME_ONSET_BEATS) {
                // One onset: its longest note stands for it.
                if (onset.note.duration > held.duration) {
                    held = onset.note;
                }
                continue;
            }
            const joined = held !== null && (relStart - heldStart) * clip.cssPixelsPerBeat < CROWDED_GAP_CSS_PX;
            release(joined);
            held = onset.note;
            heldStart = relStart;
            joinedBefore = joined;
        }
    }
    release(false);
}

/**
 * Calls `visit` for every shape a closed clip draws for its notes: each note that stands apart at
 * full strength, and for each run of crowded notes its band and those of its notes that can still
 * be told apart, by their spacing or their own length. `visibleBeats` are arrangement beats.
 */
export function forEachMidiPreviewShape(
    clip: PreviewClip,
    frame: InlineMidiFrame,
    window: MidiPitchWindow,
    { pixelScale = 1, visibleBeats }: MidiPreviewStyle,
    visit: ShapeVisitor
): void {
    const duration = clip.endBeat - clip.startBeat;
    if (duration <= 0 || frame.width <= 0) {
        return;
    }
    const configured = clip.loopEnabled && clip.loopLength && clip.loopLength > 0 ? clip.loopLength : 0;
    const lastPass = configured > 0 ? countClipLoopPasses(duration, configured) - 1 : 0;
    const shape: Clip = {
        duration,
        loopLength: lastPass > 0 ? configured : 0,
        lastPass,
        cssPixelsPerBeat: frame.width / pixelScale / duration,
    };
    const onsets = sortOnsets(clip.midiNotes, shape.loopLength, clip.midiOffsetBeats ?? 0);
    const layout = resolveMidiNoteLayout(duration, frame, window, { inline: false, pixelScale });
    const visibleInClip = visibleBeats && {
        from: visibleBeats.from - clip.startBeat,
        to: visibleBeats.to - clip.startBeat,
    };

    const shortestDrumNote = clip.drumNotes ? MIN_DRUM_NOTE_HEIGHT_CSS_PX * pixelScale : 0;

    let crowded = false;
    let from = 0;
    while (from < onsets.length) {
        const pitch = onsets[from]!.note.pitch;
        let to = from + 1;
        while (to < onsets.length && onsets[to]!.note.pitch === pitch) {
            to += 1;
        }
        const { meanGap, open, longest } = measurePitch(shape, onsets, from, to);
        crowdedGapByPitch[pitch] = meanGap;
        if (meanGap > 0) {
            crowded = true;
            let band = MELODIC_BAND;
            if (shortestDrumNote > 0) {
                const narrowestBar = layout.minWidth / pixelScale;
                band = measureDrumBand(shape, onsets, from, to, frame, shortestDrumNote, narrowestBar, meanGap);
            }
            const run = { clip: shape, layout, onsets, from, to, meanGap, longest, shortestDrumNote, band, visit };
            const noteStrength = Math.min(Math.max(meanGap - BAND_ONLY_GAP_CSS_PX, 0), 1);
            const long = noteLengthStrength(shape, longest) > 0;
            if (noteStrength === 0 && !open && !long && shape.loopLength > 0) {
                visitSolidLoop(run);
            } else {
                visitRuns(run, noteStrength, visibleInClip);
            }
        }
        from = to;
    }

    // Pitches with room between their notes draw as every note does.
    forEachMidiNoteRect(clip, frame, window, { inline: false, pixelScale, visibleBeats }, (note, x, y, w, h) => {
        if (!crowded || crowdedGapByPitch[note.pitch] === 0) {
            visitNoteShape(frame, shortestDrumNote, note, x, y, w, h, 1, visit);
        }
    });
}
