import { countClipLoopPasses } from '#/utils/clipLoopProjection';

import {
    type InlineMidiFrame,
    type InlineMidiTimingClip,
    type MidiNoteRectStyle,
    type MidiPitchWindow,
    resolveMidiNoteLayout,
    resolveMidiRowHeight,
    resolveMidiRowTop,
} from './InlineMidiGeometry';
import { type ClipRenderModel } from './TimelineRenderModel';

/**
 * How a closed clip previews its notes, as rectangles on whole device pixels. Hits compete for
 * space on the row they are drawn on: one pitch for a melodic clip, the whole clip for a drum
 * clip, whose hits stand on the bottom of the note area, as tall as they are hard. A drum hit is
 * a tick no longer than a sixteenth note, however long its note is held. A hit with room to the
 * next one is a bar ending a pixel before it. Closer hits fill one shape that follows
 * the loudest of them in each pixel column. The inline editor and the hit test place every note
 * by pitch and do not come through here.
 *
 * Positions are rounded from the clip's own left edge. The view only limits which hits are walked,
 * those in it and the neighbours that decide their widths, and which pixels are emitted, so
 * scrolling never changes how the hits look.
 *
 * Neither renderer multisamples these edges: a rectangle lights the pixels whose centres it
 * covers, a centre on its left or top edge included.
 */

type PreviewClip = InlineMidiTimingClip & Pick<ClipRenderModel, 'midiNotes' | 'drumNotes'>;

const MAX_VELOCITY = 127;
/** The shortest a drum note is drawn, so the softest hit still shows. */
const MIN_DRUM_NOTE_HEIGHT_CSS_PX = 3;

/** Hits closer than this, in device pixels, have no room for a bar and a gap each. */
const MERGE_SPACING_PX = 2;
/** Roughly the share of the spacing that the mockup's bars cover at its zoom. */
const MERGED_STRENGTH = 0.74;
/** A merged loop denser than this in hits a pixel is drawn flat, not walked pass by pass. */
const MAX_WALKED_HITS_PER_PX = 2;
/** The longest a drum hit is drawn: a sixteenth note. */
const MAX_DRUM_HIT_BEATS = 0.25;
/** Starts closer than this are one hit. */
const SAME_ONSET_BEATS = 1e-6;
/** The most loop cycles one row walks, the same as the pass cap of `forEachMidiNoteRect`. */
const MAX_WALKED_CYCLES = 4096;
/** The cycles a walk takes on top of the passes in view: two either side, and the one the view starts in. */
const WALK_MARGIN_CYCLES = 5;
/** The most hits in view a dense loop is walked for when they start in different passes. */
const MAX_UNEVEN_LOOP_HITS = 4096;
/** Float error in a position, which must not move a half pixel either way as the view scrolls. */
const PIXEL_ERROR = 1e-6;

const nearestPixel = (edge: number): number => Math.floor(edge + 0.5 + PIXEL_ERROR);
const firstDevicePixel = (edge: number): number => Math.ceil(edge - 0.5 - PIXEL_ERROR);
/** The pixel after the last of a span ending at `edge`; a span is never under one pixel. */
const endDevicePixel = (first: number, edge: number): number => Math.max(first + 1, firstDevicePixel(edge));

type Note = PreviewClip['midiNotes'][number];

const drawnBeats = (note: Note, drum: boolean): number =>
    drum ? Math.min(note.duration, MAX_DRUM_HIT_BEATS) : note.duration;

/**
 * A note placed in the loop: it starts `start` beats into the clip on its first pass, which is
 * `phase` beats into loop cycle `cycle`. A clip that draws one pass has one cycle.
 */
type Onset = { note: Note; start: number; phase: number; cycle: number };

type SortedOnsets = {
    duration: number;
    loopLength: number;
    offset: number;
    drum: boolean;
    onsets: readonly Onset[];
};

/** The notes of one start on a row: its tallest, and the one lasting longest. */
type Hit = {
    at: number;
    tallStart: number;
    tallEnd: number;
    tallHeight: number;
    longStart: number;
    longEnd: number;
    longHeight: number;
};

/** The clip on the pixel grid. */
type Grid = {
    duration: number;
    loopLength: number;
    lastPass: number;
    pixelsPerBeat: number;
    left: number;
    right: number;
    minBarWidth: number;
};

export type MidiPreviewStyle = Pick<MidiNoteRectStyle, 'pixelScale' | 'visibleBeats'>;

/** `strength` multiplies the clip's alpha. */
type ShapeVisitor = (x: number, y: number, width: number, height: number, strength: number) => void;

/** Emits the part of a shape that lies in the pixels in view. */
function emit(visit: ShapeVisitor, x: number, y: number, width: number, height: number, strength: number): void {
    const from = Math.max(x, firstColumn);
    const to = Math.min(x + width, firstColumn + columnCount);
    if (to > from) {
        visit(from, y, to - from, height, strength);
    }
}

const sortedByNotes = new WeakMap<PreviewClip['midiNotes'], SortedOnsets>();

/** The height of the merged shape in each pixel column in view, 0 where there is none. */
let columns = new Int32Array(0);
let firstColumn = 0;
let columnCount = 0;
let lowestFilled = Infinity;
let highestFilled = -Infinity;

const emptyHit = (): Hit => ({
    at: 0,
    tallStart: 0,
    tallEnd: 0,
    tallHeight: 0,
    longStart: 0,
    longEnd: 0,
    longHeight: 0,
});
const hits: [Hit, Hit] = [emptyHit(), emptyHit()];

/** The first pass on which a hit ends after the clip's start; a clip that draws one pass has one. */
function firstSoundingPass(start: number, length: number, loopLength: number): number {
    if (loopLength === 0) {
        return 0;
    }
    return Math.max(0, Math.floor((SAME_ONSET_BEATS - start - length) / loopLength) + 1);
}

/** The hits that sound somewhere in the clip, in the order their rows are walked. */
function sortOnsets(
    notes: PreviewClip['midiNotes'],
    { duration, loopLength, lastPass }: Grid,
    offset: number,
    drum: boolean
): readonly Onset[] {
    const cached = sortedByNotes.get(notes);
    if (
        cached &&
        cached.duration === duration &&
        cached.loopLength === loopLength &&
        cached.offset === offset &&
        cached.drum === drum
    ) {
        return cached.onsets;
    }
    const onsets: Onset[] = [];
    for (const note of notes) {
        const start = note.startBeat - offset;
        const length = drawnBeats(note, drum);
        const pass = firstSoundingPass(start, length, loopLength);
        const sounds = start + pass * loopLength;
        if (pass > lastPass || sounds >= duration || sounds + length <= SAME_ONSET_BEATS) {
            continue;
        }
        const cycle = loopLength > 0 ? Math.floor(start / loopLength) : 0;
        onsets.push({ note, start, cycle, phase: start - cycle * loopLength });
    }
    onsets.sort((first, second) => (drum ? 0 : first.note.pitch - second.note.pitch) || first.phase - second.phase);
    sortedByNotes.set(notes, { duration, loopLength, offset, drum, onsets });
    return onsets;
}

/** One row being walked: its notes `onsets[from]` up to `onsets[to]`, and where their bars stand. */
type Row = {
    grid: Grid;
    drum: boolean;
    onsets: readonly Onset[];
    from: number;
    to: number;
    foot: number;
    heightOf: (note: Note) => number;
    visit: ShapeVisitor;
};

function addToHit(hit: Hit, start: number, end: number, height: number): void {
    if (height > hit.tallHeight || (height === hit.tallHeight && end > hit.tallEnd)) {
        hit.tallStart = start;
        hit.tallEnd = end;
        hit.tallHeight = height;
    }
    if (end > hit.longEnd || (end === hit.longEnd && height > hit.longHeight)) {
        hit.longStart = start;
        hit.longEnd = end;
        hit.longHeight = height;
    }
}

function startHit(hit: Hit, at: number, start: number, end: number, height: number): void {
    hit.at = at;
    hit.tallStart = start;
    hit.tallEnd = end;
    hit.tallHeight = height;
    hit.longStart = start;
    hit.longEnd = end;
    hit.longHeight = height;
}

const leftOf = ({ left, right, pixelsPerBeat }: Grid, at: number): number =>
    Math.min(right - 1, left + nearestPixel(at * pixelsPerBeat));

/** Where a bar of a note's own length ends, at least the narrowest bar from its start. */
function barEnd(grid: Grid, left: number, start: number, end: number): number {
    const width = Math.max((end - start) * grid.pixelsPerBeat, grid.minBarWidth);
    return Math.min(grid.right, endDevicePixel(left, grid.left + start * grid.pixelsPerBeat + width));
}

function fillColumns(from: number, to: number, height: number): void {
    const first = Math.max(0, from - firstColumn);
    const end = Math.min(columnCount, to - firstColumn);
    for (let column = first; column < end; column++) {
        columns[column] = Math.max(columns[column]!, height);
    }
    if (first < end) {
        lowestFilled = Math.min(lowestFilled, first);
        highestFilled = Math.max(highestFilled, end - 1);
    }
}

/** Draws the merged shape as one rectangle for each run of equal columns, and empties them. */
function flushColumns({ foot, visit }: Row): void {
    let column = lowestFilled;
    while (column <= highestFilled) {
        const height = columns[column]!;
        let end = column + 1;
        while (end <= highestFilled && columns[end] === height) {
            end += 1;
        }
        if (height > 0) {
            columns.fill(0, column, end);
            emit(visit, firstColumn + column, foot - height, end - column, height, MERGED_STRENGTH);
        }
        column = end;
    }
    lowestFilled = Infinity;
    highestFilled = -Infinity;
}

/**
 * Draws one hit, knowing the next on its row and whether the one before merged with it. Returns
 * whether it merges with the next. The merged shape takes every hit that merges and the short one
 * a run ends on; any other hit is a bar of its own. A melodic note that outlasts the next hit
 * keeps its whole length.
 */
function drawHit(row: Row, hit: Hit, next: Hit | null, joined: boolean): boolean {
    const { grid, foot, visit } = row;
    const left = leftOf(grid, hit.at);
    const merges = next !== null && (next.at - hit.at) * grid.pixelsPerBeat < MERGE_SPACING_PX - PIXEL_ERROR;
    const held = !row.drum && next !== null && hit.longEnd > next.longEnd + SAME_ONSET_BEATS;
    if (held) {
        const end = barEnd(grid, left, hit.longStart, hit.longEnd);
        emit(visit, left, foot - hit.longHeight, end - left, hit.longHeight, 1);
        if (hit.tallHeight === hit.longHeight && hit.tallEnd === hit.longEnd) {
            return merges;
        }
    }

    let end = barEnd(grid, left, hit.tallStart, hit.tallEnd);
    if (merges) {
        end = Math.max(left + 1, leftOf(grid, next.at));
    } else if (next !== null) {
        end = Math.max(left + 1, Math.min(end, leftOf(grid, next.at) - 1));
    }
    const endsRun = joined && (hit.longEnd - hit.at) * grid.pixelsPerBeat <= MERGE_SPACING_PX;
    if (merges || endsRun) {
        fillColumns(left, end, hit.tallHeight);
    } else {
        emit(visit, left, foot - hit.tallHeight, end - left, hit.tallHeight, 1);
    }
    return merges;
}

/** When in the clip the onset at `index` starts in loop cycle `cycle`, or NaN if it is not heard then. */
function heardStart({ grid, drum, onsets }: Row, cycle: number, index: number): number {
    const onset = onsets[index]!;
    const pass = cycle - onset.cycle;
    if (pass < 0 || pass > grid.lastPass) {
        return Number.NaN;
    }
    const start = onset.start + pass * grid.loopLength;
    const sounds = start < grid.duration && start + drawnBeats(onset.note, drum) > SAME_ONSET_BEATS;
    return sounds ? start : Number.NaN;
}

/** The first of the row's onsets to start at or after `beat` of loop cycle `cycle`, or `to`. */
function onsetAtOrAfter({ grid, onsets, from, to }: Row, cycle: number, beat: number): number {
    const phase = beat - cycle * grid.loopLength;
    let low = from;
    let high = to;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (onsets[middle]!.phase < phase) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return low;
}

/** A place in a walk: an onset of the row in one loop cycle. */
type Place = { cycle: number; index: number };

const walkFrom: Place = { cycle: 0, index: 0 };

/**
 * Where a walk has to start for everything from `beat` on to draw as a walk from `firstCycle`
 * would: at the last hit before `beat`, with all the notes that hit holds, or at the first of all.
 */
function placeBefore(row: Row, firstCycle: number, lastCycle: number, beat: number): Place {
    const { grid, from, to } = row;
    walkFrom.cycle = firstCycle;
    walkFrom.index = from;

    let cycle = grid.loopLength > 0 ? Math.floor(beat / grid.loopLength) : 0;
    let index: number;
    if (cycle < firstCycle) {
        return walkFrom;
    }
    if (cycle > lastCycle) {
        cycle = lastCycle;
        index = to;
    } else {
        index = onsetAtOrAfter(row, cycle, beat);
    }

    let hitAt = Number.NaN;
    while (true) {
        index -= 1;
        if (index < from) {
            cycle -= 1;
            index = to - 1;
        }
        if (cycle < firstCycle) {
            return walkFrom;
        }
        const start = heardStart(row, cycle, index);
        if (Number.isNaN(start)) {
            continue;
        }
        const at = Math.max(0, start);
        if (Number.isNaN(hitAt)) {
            hitAt = at;
        } else if (hitAt - at > SAME_ONSET_BEATS) {
            return walkFrom;
        }
        walkFrom.cycle = cycle;
        walkFrom.index = index;
    }
}

/**
 * Walks a row's hits in order of their starts, over those the view can show and the neighbour each
 * side that decides their widths.
 */
function walkRow(row: Row, longest: number, visibleBeats: MidiPreviewStyle['visibleBeats']): void {
    const { grid, onsets, from, to } = row;
    let firstCycle = 0;
    let lastCycle = 0;
    if (grid.loopLength > 0) {
        firstCycle = Infinity;
        lastCycle = -Infinity;
        for (let index = from; index < to; index++) {
            firstCycle = Math.min(firstCycle, onsets[index]!.cycle);
            lastCycle = Math.max(lastCycle, onsets[index]!.cycle + grid.lastPass);
        }
        if (visibleBeats) {
            // Two cycles beyond the view, so every hit in it has its neighbours.
            const viewFirst = Math.floor(visibleBeats.from / grid.loopLength) - 2;
            const reachFirst = Math.floor((visibleBeats.from - longest) / grid.loopLength) - 2;
            lastCycle = Math.min(lastCycle, Math.floor(visibleBeats.to / grid.loopLength) + 2);
            // Reaching back for long notes only spends what the view leaves of the cap.
            const budgetFirst = lastCycle - MAX_WALKED_CYCLES + 1;
            firstCycle = Math.max(firstCycle, Math.min(viewFirst, Math.max(reachFirst, budgetFirst)));
        }
        lastCycle = Math.min(lastCycle, firstCycle + MAX_WALKED_CYCLES - 1);
    }

    let start = walkFrom;
    start.cycle = firstCycle;
    start.index = from;
    let until = Infinity;
    if (visibleBeats) {
        // The widest a short hit is drawn: the narrowest bar or a merged column, and rounding.
        const reach = (Math.max(grid.minBarWidth, MERGE_SPACING_PX) + 2) / grid.pixelsPerBeat;
        start = placeBefore(row, firstCycle, lastCycle, visibleBeats.from - longest - reach);
        until = visibleBeats.to + reach;
    }

    let [previous, current] = hits;
    let hasPrevious = false;
    let hasCurrent = false;
    let joined = false;
    let firstIndex = start.index;
    walk: for (let cycle = start.cycle; cycle <= lastCycle; cycle++) {
        for (let index = firstIndex; index < to; index++) {
            const onset = onsets[index]!;
            const noteStart = heardStart(row, cycle, index);
            if (Number.isNaN(noteStart)) {
                continue;
            }
            const end = noteStart + drawnBeats(onset.note, row.drum);
            const at = Math.max(0, noteStart);
            const height = row.heightOf(onset.note);
            if (hasCurrent && at - current.at <= SAME_ONSET_BEATS) {
                addToHit(current, noteStart, end, height);
                continue;
            }
            // The hit past the view is complete, and has given the one before it its width.
            if (hasCurrent && current.at > until) {
                break walk;
            }
            if (hasPrevious) {
                joined = drawHit(row, previous, current, joined);
            }
            if (hasCurrent) {
                [previous, current] = [current, previous];
                hasPrevious = true;
            }
            startHit(current, at, noteStart, end, height);
            hasCurrent = true;
        }
        firstIndex = from;
    }
    if (hasPrevious) {
        joined = drawHit(row, previous, current, joined);
    }
    if (hasCurrent && current.at <= until) {
        drawHit(row, current, null, joined);
    }
    flushColumns(row);
}

/**
 * True when the row is drawn as one shape: its view holds more passes than a walk covers, or its
 * hits all merge and either stand equally tall, so the shape is flat anyway, or are too many to the
 * pixel to be worth walking. Hits that start in different passes are sparser before the last has
 * joined, so those are walked while the view holds few enough of them. The view's length decides,
 * not where it stands, so scrolling never changes the choice.
 */
function isSolidLoop(
    { grid, drum, onsets, from, to, heightOf }: Row,
    visibleBeats: MidiPreviewStyle['visibleBeats']
): boolean {
    const { duration, loopLength, pixelsPerBeat } = grid;
    if (loopLength === 0) {
        return false;
    }
    const visibleLength = visibleBeats ? Math.min(duration, visibleBeats.to - visibleBeats.from) : duration;
    const passes = Math.ceil(visibleLength / loopLength - PIXEL_ERROR);
    if (passes + WALK_MARGIN_CYCLES > MAX_WALKED_CYCLES) {
        return true;
    }

    const height = heightOf(onsets[from]!.note);
    const cycle = onsets[from]!.cycle;
    let uniform = true;
    let sameCycle = true;
    let previousPhase = onsets[to - 1]!.phase - loopLength;
    for (let index = from; index < to; index++) {
        const onset = onsets[index]!;
        if (drawnBeats(onset.note, drum) * pixelsPerBeat > MERGE_SPACING_PX) {
            return false;
        }
        if ((onset.phase - previousPhase) * pixelsPerBeat >= MERGE_SPACING_PX - PIXEL_ERROR) {
            return false;
        }
        previousPhase = onset.phase;
        uniform &&= heightOf(onset.note) === height;
        sameCycle &&= onset.cycle === cycle;
    }
    if (!uniform && to - from <= MAX_WALKED_HITS_PER_PX * loopLength * pixelsPerBeat) {
        return false;
    }
    return sameCycle || passes * (to - from) > MAX_UNEVEN_LOOP_HITS;
}

/**
 * A solid loop is one shape from its first hit to its last, as tall as its tallest. Found
 * without walking the passes, however many there are.
 */
function drawSolidLoop(row: Row): void {
    const { grid, drum, onsets, from, to, foot, visit } = row;
    let first = Infinity;
    let last = -Infinity;
    let lastEnd = 0;
    let height = 0;
    for (let index = from; index < to; index++) {
        const { note, start } = onsets[index]!;
        const length = drawnBeats(note, drum);
        const firstPass = firstSoundingPass(start, length, grid.loopLength);
        const lastPass = Math.min(grid.lastPass, Math.ceil((grid.duration - start) / grid.loopLength) - 1);
        first = Math.min(first, start + firstPass * grid.loopLength);
        const latest = start + lastPass * grid.loopLength;
        last = Math.max(last, latest);
        lastEnd = Math.max(lastEnd, latest + length);
        height = Math.max(height, row.heightOf(note));
    }
    const left = leftOf(grid, Math.max(0, first));
    emit(visit, left, foot - height, barEnd(grid, left, last, lastEnd) - left, height, MERGED_STRENGTH);
}

/** Sizes the column buffer to the pixels of the clip that are in view. */
function openColumns(grid: Grid, visibleBeats: MidiPreviewStyle['visibleBeats']): void {
    let from = grid.left;
    let to = grid.right;
    if (visibleBeats) {
        from = Math.max(from, grid.left + Math.floor(visibleBeats.from * grid.pixelsPerBeat) - 1);
        to = Math.min(to, grid.left + Math.ceil(visibleBeats.to * grid.pixelsPerBeat) + 1);
    }
    firstColumn = from;
    columnCount = Math.max(0, to - from);
    if (columns.length < columnCount) {
        columns = new Int32Array(columnCount);
    }
}

/**
 * Calls `visit` for every rectangle a closed clip draws for its notes. The frame and the
 * rectangles are in device pixels, and `visibleBeats` are arrangement beats.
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
    const layout = resolveMidiNoteLayout(duration, frame, window, { inline: false, pixelScale });
    const left = firstDevicePixel(frame.x);
    const grid: Grid = {
        duration,
        loopLength: lastPass > 0 ? configured : 0,
        lastPass,
        pixelsPerBeat: frame.width / duration,
        left,
        right: endDevicePixel(left, frame.x + frame.width),
        minBarWidth: layout.minWidth,
    };
    const drum = clip.drumNotes === true;
    const onsets = sortOnsets(clip.midiNotes, grid, clip.midiOffsetBeats ?? 0, drum);
    const visibleInClip = visibleBeats && {
        from: visibleBeats.from - clip.startBeat,
        to: visibleBeats.to - clip.startBeat,
    };
    openColumns(grid, visibleInClip);

    const noteAreaFoot = frame.contentTop + frame.contentHeight;
    const drumHeight = (note: Note): number => {
        const shortest = MIN_DRUM_NOTE_HEIGHT_CSS_PX * pixelScale;
        const bar = Math.max(shortest, (note.velocity / MAX_VELOCITY) * frame.contentHeight);
        const foot = firstDevicePixel(noteAreaFoot);
        return Math.max(1, foot - firstDevicePixel(noteAreaFoot - Math.min(frame.contentHeight, bar)));
    };

    let from = 0;
    while (from < onsets.length) {
        const pitch = onsets[from]!.note.pitch;
        let to = from;
        let longest = 0;
        while (to < onsets.length && (drum || onsets[to]!.note.pitch === pitch)) {
            longest = Math.max(longest, drawnBeats(onsets[to]!.note, drum));
            to += 1;
        }
        let foot = firstDevicePixel(noteAreaFoot);
        let heightOf = drumHeight;
        if (!drum) {
            const rowTop = resolveMidiRowTop(layout, pitch);
            const top = firstDevicePixel(rowTop);
            foot = endDevicePixel(top, rowTop + resolveMidiRowHeight(layout));
            const rowHeight = foot - top;
            heightOf = () => rowHeight;
        }
        const row: Row = { grid, drum, onsets, from, to, foot, heightOf, visit };
        if (isSolidLoop(row, visibleInClip)) {
            drawSolidLoop(row);
        } else {
            walkRow(row, longest, visibleInClip);
        }
        from = to;
    }
}
