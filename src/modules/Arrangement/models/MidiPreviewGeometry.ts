import {
    forEachMidiLoopPassSegment,
    type InlineMidiFrame,
    type InlineMidiTimingClip,
    type MidiLoopContext,
    type MidiNoteRectStyle,
    type MidiPitchWindow,
    opensPastClipEnd,
    resolveMidiLoopContext,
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
 * A looped clip repeats what one pass plays, on the pass grid its notes play on; the inline
 * geometry says what that is.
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
/** Float error in a position, which must not move a half pixel either way as the view scrolls. */
const PIXEL_ERROR = 1e-6;

function nearestPixel(edge: number): number {
    return Math.floor(edge + 0.5 + PIXEL_ERROR);
}
function firstDevicePixel(edge: number): number {
    return Math.ceil(edge - 0.5 - PIXEL_ERROR);
}
/** The pixel after the last of a span ending at `edge`; a span is never under one pixel. */
function endDevicePixel(first: number, edge: number): number {
    return Math.max(first + 1, firstDevicePixel(edge));
}

type Note = PreviewClip['midiNotes'][number];

/**
 * A note, or the tail of one that wraps, as each pass plays it: `phase` beats into the pass, and
 * `start` beats into the clip on the first. `length` is what is drawn and `reach` how long after its
 * start it still counts as heard. A clip with its loop off has one pass, opening at the clip start.
 */
type Onset = { note: Note; start: number; phase: number; length: number; reach: number };

/**
 * Everything the onsets are placed from, besides the notes themselves. All of it is measured from
 * the clip, so a clip that only moves keeps its onsets.
 */
type OnsetSource = {
    duration: number;
    shift: number;
    /** 0 with the loop off. */
    loopLength: number;
    lastPass: number;
    /** How far the clip start is past its loop anchor; undefined with no anchor, or the loop off. */
    anchorAdvance: number | undefined;
    midiOffsetBeats: number;
    drum: boolean;
};

type SortedOnsets = { source: OnsetSource; onsets: readonly Onset[] };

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
    loop: MidiLoopContext | null;
    /** Where the first pass opens against the clip start: there or before it. */
    shift: number;
    /** 0 for a clip that draws one pass. */
    loopLength: number;
    lastPass: number;
    pixelsPerBeat: number;
    left: number;
    right: number;
    minBarWidth: number;
};

export type MidiPreviewStyle = Pick<MidiNoteRectStyle, 'pixelScale' | 'visibleBeats'>;

/** `strength` multiplies the clip's alpha. */
type PreviewShape = { x: number; y: number; width: number; height: number; strength: number };

/** The same object comes to every call, rewritten, so a visitor keeps its values and not the object. */
type ShapeVisitor = (shape: Readonly<PreviewShape>) => void;

const shape: PreviewShape = { x: 0, y: 0, width: 0, height: 0, strength: 1 };

/** Hands on the part of a shape standing on the row's foot that lies in the pixels in view. */
function emit({ foot, visit }: Row, x: number, width: number, height: number): void {
    const from = Math.max(x, firstColumn);
    const to = Math.min(x + width, firstColumn + columnCount);
    if (to > from) {
        shape.x = from;
        shape.y = foot - height;
        shape.width = to - from;
        shape.height = height;
        visit(shape);
    }
}

function emitBar(row: Row, x: number, width: number, height: number): void {
    shape.strength = 1;
    emit(row, x, width, height);
}

function emitMerged(row: Row, x: number, width: number, height: number): void {
    shape.strength = MERGED_STRENGTH;
    emit(row, x, width, height);
}

const sortedByNotes = new WeakMap<PreviewClip['midiNotes'], SortedOnsets>();

/** The height of the merged shape in each pixel column in view, 0 where there is none. */
let columns = new Int32Array(0);
let firstColumn = 0;
let columnCount = 0;
let lowestFilled = Infinity;
let highestFilled = -Infinity;

function emptyHit(): Hit {
    return {
        at: 0,
        tallStart: 0,
        tallEnd: 0,
        tallHeight: 0,
        longStart: 0,
        longEnd: 0,
        longHeight: 0,
    };
}
/** A walk along a row: the hit being gathered, the one before it, and how far the walk goes. */
type Walk = {
    previous: Hit;
    current: Hit;
    hasPrevious: boolean;
    hasCurrent: boolean;
    /** Whether the hit before `previous` merged with it. */
    joined: boolean;
    until: number;
};

const walk: Walk = {
    previous: emptyHit(),
    current: emptyHit(),
    hasPrevious: false,
    hasCurrent: false,
    joined: false,
    until: Infinity,
};

/** One note on one pass, in beats into the clip, and the height it is drawn at. */
type Placed = { start: number; end: number; height: number };

const placed: Placed = { start: 0, end: 0, height: 0 };

/** The loop cycles a walk goes through, the first and the last. */
const walked = { first: 0, last: 0 };

/** The first pass on which a hit is still heard after the clip's start; one pass has no other. */
function firstSoundingPass(start: number, reach: number, loopLength: number): number {
    if (loopLength === 0) {
        return 0;
    }
    return Math.max(0, Math.floor((SAME_ONSET_BEATS - start - reach) / loopLength) + 1);
}

/** The hits that sound somewhere in the clip. */
function placeOnsets(clip: PreviewClip, grid: Grid, drum: boolean): Onset[] {
    const { duration, loop, shift, loopLength, lastPass } = grid;
    const onsets: Onset[] = [];
    function place(note: Note, phase: number, beats: number): void {
        const length = drum ? Math.min(beats, MAX_DRUM_HIT_BEATS) : beats;
        // A looped note of no length is heard where it starts, as its note rectangle is.
        const reach = loop ? Math.max(length, 2 * SAME_ONSET_BEATS) : length;
        const start = shift + phase;
        const pass = firstSoundingPass(start, reach, loopLength);
        const sounds = start + pass * loopLength;
        if (pass <= lastPass && sounds < duration && sounds + reach > SAME_ONSET_BEATS) {
            onsets.push({ note, start, phase, length, reach });
        }
    }

    if (loop) {
        forEachMidiLoopPassSegment(clip, loop, place);
        return onsets;
    }
    const offset = clip.midiOffsetBeats ?? 0;
    for (const note of clip.midiNotes) {
        place(note, note.startBeat - offset, note.duration);
    }
    return onsets;
}

function isSameSource(first: OnsetSource, second: OnsetSource): boolean {
    return (
        first.duration === second.duration &&
        first.shift === second.shift &&
        first.loopLength === second.loopLength &&
        first.lastPass === second.lastPass &&
        first.anchorAdvance === second.anchorAdvance &&
        first.midiOffsetBeats === second.midiOffsetBeats &&
        first.drum === second.drum
    );
}

/** The clip's onsets in the order their rows are walked, kept while nothing they come from changes. */
function sortOnsets(clip: PreviewClip, grid: Grid, drum: boolean): readonly Onset[] {
    const anchor = grid.loop ? clip.loopOriginBeat : undefined;
    const source: OnsetSource = {
        duration: grid.duration,
        shift: grid.shift,
        loopLength: grid.loop?.loopLen ?? 0,
        lastPass: grid.lastPass,
        anchorAdvance: anchor === undefined ? undefined : clip.startBeat - anchor,
        midiOffsetBeats: clip.midiOffsetBeats ?? 0,
        drum,
    };
    const cached = sortedByNotes.get(clip.midiNotes);
    if (cached && isSameSource(cached.source, source)) {
        return cached.onsets;
    }
    const onsets = placeOnsets(clip, grid, drum);
    onsets.sort((first, second) => (drum ? 0 : first.note.pitch - second.note.pitch) || first.phase - second.phase);
    sortedByNotes.set(clip.midiNotes, { source, onsets });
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

function onsetAt({ onsets }: Pick<Row, 'onsets'>, index: number): Onset {
    const onset = onsets[index];
    if (!onset) {
        throw new RangeError(`No onset at ${index}`);
    }
    return onset;
}

function columnHeight(column: number): number {
    const height = columns[column];
    if (height === undefined) {
        throw new RangeError(`No column at ${column}`);
    }
    return height;
}

function addToHit(hit: Hit, { start, end, height }: Placed): void {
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

function startHit(hit: Hit, at: number, { start, end, height }: Placed): void {
    hit.at = at;
    hit.tallStart = start;
    hit.tallEnd = end;
    hit.tallHeight = height;
    hit.longStart = start;
    hit.longEnd = end;
    hit.longHeight = height;
}

function leftOf({ left, right, pixelsPerBeat }: Grid, at: number): number {
    return Math.min(right - 1, left + nearestPixel(at * pixelsPerBeat));
}

/** Where a bar of a note's own length ends, at least the narrowest bar from its start. */
function barEnd(grid: Grid, left: number, start: number, end: number): number {
    const width = Math.max((end - start) * grid.pixelsPerBeat, grid.minBarWidth);
    return Math.min(grid.right, endDevicePixel(left, grid.left + start * grid.pixelsPerBeat + width));
}

function fillColumns(from: number, to: number, height: number): void {
    const first = Math.max(0, from - firstColumn);
    const end = Math.min(columnCount, to - firstColumn);
    for (let column = first; column < end; column++) {
        columns[column] = Math.max(columnHeight(column), height);
    }
    if (first < end) {
        lowestFilled = Math.min(lowestFilled, first);
        highestFilled = Math.max(highestFilled, end - 1);
    }
}

/** Draws the merged shape as one rectangle for each run of equal columns, and empties them. */
function flushColumns(row: Row): void {
    let column = lowestFilled;
    while (column <= highestFilled) {
        const height = columnHeight(column);
        let end = column + 1;
        while (end <= highestFilled && columns[end] === height) {
            end += 1;
        }
        if (height > 0) {
            columns.fill(0, column, end);
            emitMerged(row, firstColumn + column, end - column, height);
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
    const { grid } = row;
    const left = leftOf(grid, hit.at);
    const merges = next !== null && (next.at - hit.at) * grid.pixelsPerBeat < MERGE_SPACING_PX - PIXEL_ERROR;
    const held = !row.drum && next !== null && hit.longEnd > next.longEnd + SAME_ONSET_BEATS;
    if (held) {
        const end = barEnd(grid, left, hit.longStart, hit.longEnd);
        emitBar(row, left, end - left, hit.longHeight);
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
        emitBar(row, left, end - left, hit.tallHeight);
    }
    return merges;
}

/** When in the clip the onset at `index` starts in loop cycle `cycle`, or NaN if it is not heard then. */
function heardStart({ grid }: Row, cycle: number, onset: Onset): number {
    if (cycle < 0 || cycle > grid.lastPass) {
        return Number.NaN;
    }
    const start = onset.start + cycle * grid.loopLength;
    const sounds = start < grid.duration && start + onset.reach > SAME_ONSET_BEATS;
    return sounds ? start : Number.NaN;
}

/** The first of the row's onsets to start at or after `beat` of loop cycle `cycle`, or `to`. */
function onsetAtOrAfter(row: Row, cycle: number, beat: number): number {
    const phase = beat - row.grid.shift - cycle * row.grid.loopLength;
    let low = row.from;
    let high = row.to;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (onsetAt(row, middle).phase < phase) {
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

    let cycle = grid.loopLength > 0 ? Math.floor((beat - grid.shift) / grid.loopLength) : 0;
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
        const start = heardStart(row, cycle, onsetAt(row, index));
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

/** The loop cycles to walk a row through: all of them, or those the view reaches, up to the cap. */
function walkedCycles(row: Row, longest: number, visibleBeats: MidiPreviewStyle['visibleBeats']): typeof walked {
    const { grid } = row;
    walked.first = 0;
    walked.last = 0;
    if (grid.loopLength === 0) {
        return walked;
    }
    let firstCycle = 0;
    let lastCycle = grid.lastPass;
    if (visibleBeats) {
        // Two cycles beyond the view, so every hit in it has its neighbours.
        const from = visibleBeats.from - grid.shift;
        const viewFirst = Math.floor(from / grid.loopLength) - 2;
        const reachFirst = Math.floor((from - longest) / grid.loopLength) - 2;
        lastCycle = Math.min(lastCycle, Math.floor((visibleBeats.to - grid.shift) / grid.loopLength) + 2);
        // Reaching back for long notes only spends what the view leaves of the cap.
        const budgetFirst = lastCycle - MAX_WALKED_CYCLES + 1;
        firstCycle = Math.max(firstCycle, Math.min(viewFirst, Math.max(reachFirst, budgetFirst)));
    }
    walked.first = firstCycle;
    walked.last = Math.min(lastCycle, firstCycle + MAX_WALKED_CYCLES - 1);
    return walked;
}

/**
 * Takes the note in `placed`, sounding from `at`, into the hit being gathered or as the start of the
 * next one, which draws the one before. False once the walk has gone far enough.
 */
function gatherHit(row: Row, at: number): boolean {
    if (walk.hasCurrent && at - walk.current.at <= SAME_ONSET_BEATS) {
        addToHit(walk.current, placed);
        return true;
    }
    // The hit past the view is complete, and has given the one before it its width.
    if (walk.hasCurrent && walk.current.at > walk.until) {
        return false;
    }
    if (walk.hasPrevious) {
        walk.joined = drawHit(row, walk.previous, walk.current, walk.joined);
    }
    if (walk.hasCurrent) {
        const spare = walk.previous;
        walk.previous = walk.current;
        walk.current = spare;
        walk.hasPrevious = true;
    }
    startHit(walk.current, at, placed);
    walk.hasCurrent = true;
    return true;
}

/** Draws the hits still held when a walk ends. */
function drawHeldHits(row: Row): void {
    if (walk.hasPrevious) {
        walk.joined = drawHit(row, walk.previous, walk.current, walk.joined);
    }
    if (walk.hasCurrent && walk.current.at <= walk.until) {
        drawHit(row, walk.current, null, walk.joined);
    }
}

/**
 * Walks a row's hits in order of their starts, over those the view can show and the neighbour each
 * side that decides their widths.
 */
function walkRow(row: Row, longest: number, visibleBeats: MidiPreviewStyle['visibleBeats']): void {
    const { grid, from, to } = row;
    const { first: firstCycle, last: lastCycle } = walkedCycles(row, longest, visibleBeats);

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

    walk.hasPrevious = false;
    walk.hasCurrent = false;
    walk.joined = false;
    walk.until = until;
    let firstIndex = start.index;
    cycles: for (let cycle = start.cycle; cycle <= lastCycle; cycle++) {
        for (let index = firstIndex; index < to; index++) {
            const onset = onsetAt(row, index);
            const noteStart = heardStart(row, cycle, onset);
            if (Number.isNaN(noteStart)) {
                continue;
            }
            placed.start = noteStart;
            placed.end = noteStart + onset.length;
            placed.height = row.heightOf(onset.note);
            if (!gatherHit(row, Math.max(0, noteStart))) {
                break cycles;
            }
        }
        firstIndex = from;
    }
    drawHeldHits(row);
    flushColumns(row);
}

/**
 * True when the row is drawn as one shape: its view holds more passes than a walk covers, or its
 * hits all merge and either stand equally tall, so the shape is flat anyway, or are too many to the
 * pixel to be worth walking. The view's length decides, not where it stands, so scrolling never
 * changes the choice.
 */
function isSolidLoop(row: Row, visibleBeats: MidiPreviewStyle['visibleBeats']): boolean {
    const { grid, from, to, heightOf } = row;
    const { duration, loopLength, pixelsPerBeat } = grid;
    if (loopLength === 0) {
        return false;
    }
    const visibleLength = visibleBeats ? Math.min(duration, visibleBeats.to - visibleBeats.from) : duration;
    const passes = Math.ceil(visibleLength / loopLength - PIXEL_ERROR);
    if (passes + WALK_MARGIN_CYCLES > MAX_WALKED_CYCLES) {
        return true;
    }

    const height = heightOf(onsetAt(row, from).note);
    let uniform = true;
    let previousPhase = onsetAt(row, to - 1).phase - loopLength;
    for (let index = from; index < to; index++) {
        const onset = onsetAt(row, index);
        if (onset.length * pixelsPerBeat > MERGE_SPACING_PX) {
            return false;
        }
        if ((onset.phase - previousPhase) * pixelsPerBeat >= MERGE_SPACING_PX - PIXEL_ERROR) {
            return false;
        }
        previousPhase = onset.phase;
        uniform &&= heightOf(onset.note) === height;
    }
    return uniform || to - from > MAX_WALKED_HITS_PER_PX * loopLength * pixelsPerBeat;
}

/**
 * A solid loop is one shape from its first hit to its last, as tall as its tallest. Found
 * without walking the passes, however many there are.
 */
function drawSolidLoop(row: Row): void {
    const { grid, from, to } = row;
    let first = Infinity;
    let last = -Infinity;
    let lastEnd = 0;
    let height = 0;
    for (let index = from; index < to; index++) {
        const { note, start, length, reach } = onsetAt(row, index);
        const firstPass = firstSoundingPass(start, reach, grid.loopLength);
        const lastPass = Math.min(grid.lastPass, Math.ceil((grid.duration - start) / grid.loopLength) - 1);
        first = Math.min(first, start + firstPass * grid.loopLength);
        const latest = start + lastPass * grid.loopLength;
        last = Math.max(last, latest);
        lastEnd = Math.max(lastEnd, latest + length);
        height = Math.max(height, row.heightOf(note));
    }
    const left = leftOf(grid, Math.max(0, first));
    emitMerged(row, left, barEnd(grid, left, last, lastEnd) - left, height);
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

function layGrid(clip: PreviewClip, frame: InlineMidiFrame, minBarWidth: number): Grid {
    const duration = clip.endBeat - clip.startBeat;
    const loop = resolveMidiLoopContext(clip, duration);

    let shift = 0;
    let lastPass = 0;
    if (loop) {
        const { firstPassStartBeat, passCount } = loop.grid;
        shift = firstPassStartBeat - clip.startBeat;
        lastPass = passCount - 1;
        while (lastPass > 0 && opensPastClipEnd(clip, firstPassStartBeat + lastPass * loop.loopLen)) {
            lastPass -= 1;
        }
    }

    const left = firstDevicePixel(frame.x);
    return {
        duration,
        loop,
        shift,
        loopLength: loop && lastPass > 0 ? loop.loopLen : 0,
        lastPass,
        pixelsPerBeat: frame.width / duration,
        left,
        right: endDevicePixel(left, frame.x + frame.width),
        minBarWidth,
    };
}

/** The end of the row starting at `from`: all of a drum clip's hits, else those of one pitch. */
function rowEnd(onsets: readonly Onset[], from: number, drum: boolean): number {
    if (drum) {
        return onsets.length;
    }
    const { pitch } = onsetAt({ onsets }, from).note;
    let to = from + 1;
    while (to < onsets.length && onsetAt({ onsets }, to).note.pitch === pitch) {
        to += 1;
    }
    return to;
}

/** The longest any of the row's hits is drawn, in beats. */
function longestHit(row: Row): number {
    let longest = 0;
    for (let index = row.from; index < row.to; index++) {
        longest = Math.max(longest, onsetAt(row, index).length);
    }
    return longest;
}

/** Where a pitch's bars stand, all of them as tall as its row. */
function pitchBand(layout: ReturnType<typeof resolveMidiNoteLayout>, pitch: number): Pick<Row, 'foot' | 'heightOf'> {
    const rowTop = resolveMidiRowTop(layout, pitch);
    const top = firstDevicePixel(rowTop);
    const foot = endDevicePixel(top, rowTop + resolveMidiRowHeight(layout));
    const rowHeight = foot - top;
    return { foot, heightOf: () => rowHeight };
}

/**
 * Calls `visit` for every rectangle a closed clip draws for its notes. The frame and the
 * rectangles are in device pixels, and `visibleBeats` are arrangement beats.
 */
export function forEachMidiPreviewShape(
    clip: PreviewClip,
    { frame, window }: { frame: InlineMidiFrame; window: MidiPitchWindow },
    { pixelScale = 1, visibleBeats }: MidiPreviewStyle,
    visit: ShapeVisitor
): void {
    const duration = clip.endBeat - clip.startBeat;
    if (duration <= 0 || frame.width <= 0) {
        return;
    }
    const layout = resolveMidiNoteLayout(duration, frame, window, { inline: false, pixelScale });
    const grid = layGrid(clip, frame, layout.minWidth);
    const drum = clip.drumNotes === true;
    const onsets = sortOnsets(clip, grid, drum);
    const visibleInClip = visibleBeats && {
        from: visibleBeats.from - clip.startBeat,
        to: visibleBeats.to - clip.startBeat,
    };
    openColumns(grid, visibleInClip);

    const noteAreaFoot = frame.contentTop + frame.contentHeight;
    function drumHeight(note: Note): number {
        const shortest = MIN_DRUM_NOTE_HEIGHT_CSS_PX * pixelScale;
        const bar = Math.max(shortest, (note.velocity / MAX_VELOCITY) * frame.contentHeight);
        const foot = firstDevicePixel(noteAreaFoot);
        return Math.max(1, foot - firstDevicePixel(noteAreaFoot - Math.min(frame.contentHeight, bar)));
    }

    const drumBand = { foot: firstDevicePixel(noteAreaFoot), heightOf: drumHeight };
    let from = 0;
    while (from < onsets.length) {
        const to = rowEnd(onsets, from, drum);
        const band = drum ? drumBand : pitchBand(layout, onsetAt({ onsets }, from).note.pitch);
        // Written out: a spread here makes every read of the row slower.
        const row: Row = { grid, drum, onsets, from, to, foot: band.foot, heightOf: band.heightOf, visit };
        if (isSolidLoop(row, visibleInClip)) {
            drawSolidLoop(row);
        } else {
            walkRow(row, longestHit(row), visibleInClip);
        }
        from = to;
    }
}
