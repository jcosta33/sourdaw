import { type NoteBlob } from '#/modules/Knead/stores';
import { nearestScaleSemitoneCents } from '#/utils/Music/MusicalScale';
import { formatMidiNoteName } from '#/utils/noteNames';

import {
    RULER_HEIGHT,
    TOTAL_ROWS,
    getPianoRollContentHeight,
    getPianoRollRowAtY,
} from '../../../helpers/pianoRollConstants';
import { getVisibleBlobSpan, sourceSecondsToX, type SourceWindow } from '../kneadWindowGeometry';

export const KNEAD_STRIP_HEIGHT = 47;
const KNEAD_MAX_ROW_HEIGHT = 24;
const KNEAD_MIN_ROW_HEIGHT = 14;
const KNEAD_ROWS_FITTED = 11;
const MAX_NOTE_HEIGHT = 16;
const HIGHEST_PITCH = TOTAL_ROWS - 1;
const MIDDLE_C_PITCH = 60;
const CENTS_PER_SEMITONE = 100;

/** What the display shows: its size, its row height and where it is scrolled to. */
export type KneadView = {
    width: number;
    height: number;
    rowHeight: number;
    scrollLeft: number;
    scrollTop: number;
    pixelsPerSecond: number;
    window: SourceWindow;
};

export type KneadNoteBox = { x: number; y: number; width: number; height: number };

export type KneadPitchDescription = {
    detected: string;
    target: string;
    shift: string;
};

export const resolveKneadRowHeight = (viewportHeight: number): number => {
    const fitted = Math.floor((viewportHeight - RULER_HEIGHT - KNEAD_STRIP_HEIGHT) / KNEAD_ROWS_FITTED);
    return Math.max(KNEAD_MIN_ROW_HEIGHT, Math.min(KNEAD_MAX_ROW_HEIGHT, fitted));
};

export const getKneadContentHeight = (rowHeight: number): number =>
    getPianoRollContentHeight(TOTAL_ROWS, rowHeight) + KNEAD_STRIP_HEIGHT;

export const kneadSecondsToX = (view: KneadView, sourceSeconds: number): number =>
    sourceSecondsToX(sourceSeconds, view.window.startSeconds, view.pixelsPerSecond) - view.scrollLeft;

export const kneadCentsToY = (view: KneadView, cents: number): number =>
    RULER_HEIGHT + (HIGHEST_PITCH - cents / CENTS_PER_SEMITONE + 0.5) * view.rowHeight - view.scrollTop;

export const isInKneadRows = (view: KneadView, y: number): boolean =>
    y >= RULER_HEIGHT && y < view.height - KNEAD_STRIP_HEIGHT;

/** The pitch of the row under `y`, or null over the ruler and the strip. */
export const kneadPitchAtY = (view: KneadView, y: number): number | null => {
    if (!isInKneadRows(view, y)) {
        return null;
    }
    const row = getPianoRollRowAtY(y + view.scrollTop, TOTAL_ROWS, view.rowHeight);
    if (row === null) {
        return null;
    }
    return HIGHEST_PITCH - row;
};

/** The pitch the voice sang. A note stored without one only has where it stands now. */
export const sungCentsOf = (blob: NoteBlob): number => {
    if (Number.isFinite(blob.originalPitchCenterCents)) {
        return blob.originalPitchCenterCents;
    }
    return blob.pitchCenterCents;
};

export const isMovedKneadBlob = (blob: NoteBlob): boolean => sungCentsOf(blob) !== blob.pitchCenterCents;

/** Where the middle of the view opens, in rows from the highest pitch. */
export const resolveKneadOpeningRow = (blobs: readonly NoteBlob[]): number => {
    const sung = blobs.map(sungCentsOf).filter((cents) => Number.isFinite(cents));
    let pitch = MIDDLE_C_PITCH;
    if (sung.length > 0) {
        const total = sung.reduce((sum, cents) => sum + cents, 0);
        pitch = Math.round(total / sung.length / CENTS_PER_SEMITONE);
    }
    return HIGHEST_PITCH - pitch + 0.5;
};

/** A note's rectangle at a pitch, or null when the clip's window holds none of it. */
export const getKneadNoteBox = (blob: NoteBlob, cents: number, view: KneadView): KneadNoteBox | null => {
    const span = getVisibleBlobSpan(blob, view.window, view.pixelsPerSecond);
    if (!span || !Number.isFinite(cents)) {
        return null;
    }
    const height = Math.min(view.rowHeight - 4, MAX_NOTE_HEIGHT);
    return {
        x: span.x - view.scrollLeft + 0.5,
        y: kneadCentsToY(view, cents) - height / 2,
        width: Math.max(4, span.width - 1),
        height,
    };
};

/** A whole number of cents with its sign, using the true minus. */
export const formatKneadCents = (cents: number): string => {
    if (cents < 0) {
        return `−${String(Math.abs(cents))}`;
    }
    return `+${String(cents)}`;
};

/** The nearest note of the scale, and how far the pitch is from it. */
export const describeKneadTip = (cents: number, keyRoot: number, scaleName: string): string | null => {
    const target = nearestScaleSemitoneCents(cents, keyRoot, scaleName);
    const name = formatMidiNoteName(target / CENTS_PER_SEMITONE);
    if (!name) {
        return null;
    }
    const off = Math.round(cents - target);
    if (off === 0) {
        return name;
    }
    return `${name} ${formatKneadCents(off)} cents`;
};

const formatSignedCents = (cents: number): string => `${cents > 0 ? '+' : ''}${String(cents)}¢`;

const formatPitchNote = (cents: number): string | null => {
    if (!Number.isFinite(cents)) {
        return null;
    }
    const midiNote = Math.round(cents / CENTS_PER_SEMITONE);
    const label = formatMidiNoteName(midiNote);
    if (!label) {
        return null;
    }
    return `${label} ${formatSignedCents(Math.round(cents - midiNote * CENTS_PER_SEMITONE))}`;
};

export const describeKneadPitch = (blob: NoteBlob): KneadPitchDescription | null => {
    const detectedCents = sungCentsOf(blob);
    const targetCents = blob.pitchCenterCents;
    const detected = formatPitchNote(detectedCents);
    const target = formatPitchNote(targetCents);
    if (!detected || !target) {
        return null;
    }
    const shiftCents = Math.round(targetCents - detectedCents);
    const semitones = shiftCents / CENTS_PER_SEMITONE;
    const shiftSign = shiftCents >= 0 ? '+' : '';
    const semitoneSign = semitones >= 0 ? '+' : '';
    return {
        detected,
        target,
        shift: `${shiftSign}${String(shiftCents)}¢ (${semitoneSign}${semitones.toFixed(2)} st)`,
    };
};
