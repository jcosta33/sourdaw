import { type MidiNote } from '../../../models/MidiNoteViewTypes';
import { type ClipPlacement, beatToPianoRollX, resolveAudibleNoteWindow } from '../../helpers/audibleNoteWindow';
import {
    HIT_NOTE_INSET_X,
    type PianoRollLassoPath,
    getHitNoteWidth,
    getPaintedNoteLeft,
    getPaintedNoteWidth,
    getVisiblePitches,
} from '../../helpers/pianoRollConstants';

/** Visible horizontal slice of the arrangement, in content pixels. */
export type ViewportRange = { leftPx: number; rightPx: number };

export type PianoRollDragPreview = {
    noteIds: Set<string>;
    beatDelta: number;
    pitchDelta: number;
    durationOverride?: Map<string, number>;
    beatOverride?: Map<string, { beat: number; duration: number }>;
    /** A held note whose id the gesture cannot know yet. */
    isHeld?: (note: Pick<MidiNote, 'pitch' | 'startBeat'>) => boolean;
} | null;

type RenderClip = {
    id: string;
    type: string;
    color: string;
    startBeat?: number;
    endBeat?: number;
    midiOffsetBeats?: number;
    loopEnabled?: boolean;
    loopLength?: number;
    loopOriginBeat?: number;
};

export type PianoRollRenderTrack = {
    id: string;
    kind: string;
    color: string;
    clips: RenderClip[];
};

export type PianoRollNoteHit = {
    note: MidiNote;
    edge: 'body' | 'left' | 'right';
    ownerClipId: string;
};

export type PianoRollClipWindow = NonNullable<ReturnType<typeof resolveAudibleNoteWindow>>;

type SpanVisibilityInput = {
    startBeat: number;
    duration: number;
    beatWidth: number;
    view: ViewportRange;
    originBeat?: number;
};

/** True when a note's painted span overlaps the visible slice at all. */
export function isSpanVisible({
    startBeat,
    duration,
    beatWidth,
    view,
    originBeat = 0,
}: SpanVisibilityInput): boolean {
    const startPx = getPaintedNoteLeft(startBeat, beatWidth, originBeat);
    const width = getPaintedNoteWidth(duration * beatWidth);
    return startPx <= view.rightPx && startPx + width >= view.leftPx;
}

export function buildPitchToRow(visiblePitches: readonly number[]): Map<number, number> {
    const pitchToRow = new Map<number, number>();
    for (const [row, pitch] of visiblePitches.entries()) {
        pitchToRow.set(pitch, row);
    }
    return pitchToRow;
}

type HitTestGeometry = {
    x: number;
    y: number;
    beatWidth: number;
    rowHeight: number;
    pitchToRow: Map<number, number>;
    originBeat: number;
};

function testNoteList(noteList: MidiNote[], ownerClipId: string, geometry: HitTestGeometry): PianoRollNoteHit | null {
    for (let index = noteList.length - 1; index >= 0; index--) {
        const note = noteList[index];
        if (!note) {
            continue;
        }
        const row = geometry.pitchToRow.get(note.pitch) ?? -1;
        if (row === -1) {
            continue;
        }
        const nx = beatToPianoRollX(note.startBeat, geometry.beatWidth, geometry.originBeat);
        const ny = row * geometry.rowHeight;
        const nw = note.duration * geometry.beatWidth;
        const hitLeft = nx + HIT_NOTE_INSET_X;
        const hitWidth = getHitNoteWidth(nw);
        const hitRight = hitLeft + hitWidth;
        const edgeWidth = Math.min(8, hitWidth / 4);
        if (
            geometry.x >= nx &&
            geometry.x <= Math.max(nx + nw, hitRight) &&
            geometry.y >= ny &&
            geometry.y <= ny + geometry.rowHeight
        ) {
            if (geometry.x <= hitLeft + edgeWidth) {
                return { note, edge: 'left', ownerClipId };
            }
            if (geometry.x >= hitRight - edgeWidth) {
                return { note, edge: 'right', ownerClipId };
            }
            return { note, edge: 'body', ownerClipId };
        }
    }
    return null;
}

export type PianoRollHitTestInput = {
    x: number;
    y: number;
    beatWidth: number;
    rowHeight: number;
    scaleType: string;
    scaleRoot: number;
    isFolded: boolean;
    notes: MidiNote[];
    clipId: string;
    openedClipNotes?: Record<string, MidiNote[]>;
    originBeat?: number;
};

export function hitTestPianoRollNotes(input: PianoRollHitTestInput): PianoRollNoteHit | null {
    const visiblePitches = getVisiblePitches(input.scaleType, input.scaleRoot, input.isFolded);
    const pitchToRow = buildPitchToRow(visiblePitches);
    const geometry: HitTestGeometry = {
        x: input.x,
        y: input.y,
        beatWidth: input.beatWidth,
        rowHeight: input.rowHeight,
        pitchToRow,
        originBeat: input.originBeat ?? 0,
    };
    const primaryHit = testNoteList(input.notes, input.clipId, geometry);
    if (primaryHit) {
        return primaryHit;
    }
    if (!input.openedClipNotes) {
        return null;
    }
    const openedEntries = Object.entries(input.openedClipNotes);
    for (let entryIndex = openedEntries.length - 1; entryIndex >= 0; entryIndex--) {
        const entry = openedEntries[entryIndex];
        if (!entry) {
            continue;
        }
        const [openedId, openedNotes] = entry;
        if (openedId === input.clipId) {
            continue;
        }
        const hit = testNoteList(openedNotes, openedId, geometry);
        if (hit) {
            return hit;
        }
    }
    return null;
}

export type PianoRollRubberBandRect = { x: number; y: number; w: number; h: number };

export type RubberBandSelectionInput = {
    rect: PianoRollRubberBandRect;
    beatWidth: number;
    rowHeight: number;
    visiblePitches: readonly number[];
    notes: MidiNote[];
    clipId: string;
    openedClipNotes?: Record<string, MidiNote[]>;
    originBeat?: number;
};

function collectRubberBandHits(
    hitIds: Set<string>,
    noteList: MidiNote[],
    input: RubberBandSelectionInput,
    pitchToRow: Map<number, number>
): void {
    const { rect, beatWidth, rowHeight, originBeat = 0 } = input;
    for (const note of noteList) {
        const row = pitchToRow.get(note.pitch);
        if (row === undefined) {
            continue;
        }
        const nx = beatToPianoRollX(note.startBeat, beatWidth, originBeat);
        const ny = row * rowHeight;
        const nw = note.duration * beatWidth;
        if (nx + nw > rect.x && nx < rect.x + rect.w && ny + rowHeight > rect.y && ny < rect.y + rect.h) {
            hitIds.add(note.id);
        }
    }
}

export function selectNotesInRubberBand(input: RubberBandSelectionInput): Set<string> {
    const pitchToRow = buildPitchToRow(input.visiblePitches);
    const hitIds = new Set<string>();
    collectRubberBandHits(hitIds, input.notes, input, pitchToRow);
    if (input.openedClipNotes) {
        for (const [openedId, openedNotes] of Object.entries(input.openedClipNotes)) {
            if (openedId === input.clipId) {
                continue;
            }
            collectRubberBandHits(hitIds, openedNotes, input, pitchToRow);
        }
    }
    return hitIds;
}

export type PianoRollLassoSelectionInput = {
    path: PianoRollLassoPath;
    beatWidth: number;
    rowHeight: number;
    visiblePitches: readonly number[];
    notes: MidiNote[];
    clipId: string;
    openedClipNotes?: Record<string, MidiNote[]>;
    originBeat?: number;
};

type LassoBounds = { minX: number; minY: number; maxX: number; maxY: number };

function lassoBounds(path: PianoRollLassoPath): LassoBounds {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const point of path) {
        if (point.x < minX) {
            minX = point.x;
        }
        if (point.y < minY) {
            minY = point.y;
        }
        if (point.x > maxX) {
            maxX = point.x;
        }
        if (point.y > maxY) {
            maxY = point.y;
        }
    }
    return { minX, minY, maxX, maxY };
}

function pointInLasso(px: number, py: number, path: PianoRollLassoPath): boolean {
    let inside = false;
    for (let index = 0, jIndex = path.length - 1; index < path.length; jIndex = index++) {
        const pi = path[index];
        const pj = path[jIndex];
        if (!pi || !pj) {
            continue;
        }
        if (pi.y > py !== pj.y > py && px < ((pj.x - pi.x) * (py - pi.y)) / (pj.y - pi.y) + pi.x) {
            inside = !inside;
        }
    }
    return inside;
}

type LassoNoteInput = {
    note: MidiNote;
    row: number;
    beatWidth: number;
    rowHeight: number;
    path: PianoRollLassoPath;
    bounds: LassoBounds;
    originBeat: number;
};

function lassoEnclosesNote(input: LassoNoteInput): boolean {
    const { note, row, beatWidth, rowHeight, path, bounds, originBeat } = input;
    const nx = beatToPianoRollX(note.startBeat, beatWidth, originBeat);
    const ny = row * rowHeight;
    const nw = note.duration * beatWidth;
    const nxMax = nx + nw;
    const nyMax = ny + rowHeight;
    // A row that only touches the lasso's top is out: a lasso stopped at the ruler runs along the
    // bottom of the row hidden above it.
    if (nxMax < bounds.minX || nx > bounds.maxX || nyMax <= bounds.minY || ny > bounds.maxY) {
        return false;
    }
    const samples: Array<[number, number]> = [
        [nx, ny],
        [nxMax, ny],
        [nx, nyMax],
        [nxMax, nyMax],
        [nx + nw / 2, ny + rowHeight / 2],
    ];
    const sampleHit = samples.some(([px, py]) => pointInLasso(px, py, path));
    if (sampleHit) {
        return true;
    }
    return path.some((point) => point.x >= nx && point.x <= nxMax && point.y >= ny && point.y <= nyMax);
}

function collectLassoHits(
    enclosed: Set<string>,
    noteList: MidiNote[],
    input: PianoRollLassoSelectionInput,
    bounds: LassoBounds
): void {
    const originBeat = input.originBeat ?? 0;
    for (const note of noteList) {
        const row = input.visiblePitches.indexOf(note.pitch);
        if (row === -1) {
            continue;
        }
        if (
            lassoEnclosesNote({
                note,
                row,
                beatWidth: input.beatWidth,
                rowHeight: input.rowHeight,
                path: input.path,
                bounds,
                originBeat,
            })
        ) {
            enclosed.add(note.id);
        }
    }
}

export function selectNotesInLasso(input: PianoRollLassoSelectionInput): Set<string> {
    const bounds = lassoBounds(input.path);
    const enclosed = new Set<string>();
    collectLassoHits(enclosed, input.notes, input, bounds);
    if (input.openedClipNotes) {
        for (const [openedId, openedNotes] of Object.entries(input.openedClipNotes)) {
            if (openedId === input.clipId) {
                continue;
            }
            collectLassoHits(enclosed, openedNotes, input, bounds);
        }
    }
    return enclosed;
}

/** The primary clip's audible window in stored note beats, or undefined when it has no finite span. */
export function resolvePrimaryClipWindow(
    tracks: readonly PianoRollRenderTrack[] | null,
    clipId: string
): PianoRollClipWindow | undefined {
    for (const track of tracks ?? []) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (!clip) {
            continue;
        }
        const placement: ClipPlacement = {
            startBeat: clip.startBeat ?? 0,
            endBeat: clip.endBeat ?? Number.POSITIVE_INFINITY,
            midiOffsetBeats: clip.midiOffsetBeats ?? 0,
            loopEnabled: clip.loopEnabled ?? false,
            configuredLoopLengthBeats: clip.loopLength,
            loopOriginBeat: clip.loopOriginBeat,
        };
        return resolveAudibleNoteWindow(placement);
    }
    return undefined;
}
