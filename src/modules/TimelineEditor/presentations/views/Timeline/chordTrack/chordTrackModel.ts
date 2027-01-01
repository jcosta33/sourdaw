import { type KeyboardEvent, type RefObject } from 'react';

export type ChordQuality =
    | 'major'
    | 'minor'
    | 'dim'
    | 'aug'
    | 'sus2'
    | 'sus4'
    | '7'
    | 'maj7'
    | 'min7'
    | 'dim7'
    | 'aug7'
    | '6'
    | 'min6'
    | '9'
    | 'add9'
    | 'min9'
    | '7sus4';

export type ChordTrackEvent = {
    id: string;
    beat: number;
    duration: number;
    root: number;
    quality: ChordQuality;
};

export type ChordTrackViewState = {
    enabled: boolean;
    events: ChordTrackEvent[];
};

export const defaultChordTrackState: ChordTrackViewState = { enabled: false, events: [] };

export const CHORD_TRACK_LANE_HEIGHT = 20;
// Deliberate 1px visibility floor at extreme zoom-out (112-bar song zoom is ~7.9px/bar).
export const CHORD_BLOCK_MIN_RENDER_WIDTH = 1;

/** The timeline has a chord row while there are chords, or while clips follow them. */
export const showsChordRow = ({ events, enabled }: { events: readonly unknown[]; enabled: boolean }): boolean =>
    events.length > 0 || enabled;

/** Where the chord picker's next chord goes: after the last one, else at the start. */
export function getNextChordBeat(events: readonly ChordTrackEvent[]): number {
    const lastEvent = events.at(-1);
    return lastEvent ? lastEvent.beat + lastEvent.duration : 0;
}

/** Chord qualities offered in the quick-add menu. */
export const ADD_MENU_QUALITIES: ChordQuality[] = ['major', 'minor', '7', 'maj7', 'min7', 'dim', 'sus4'];

/** Marks the chord picker, which hangs from the body and so outside the control that opened it. */
export const PICKER_ATTRIBUTE = { 'data-chord-picker': true } as const;
export const PICKER_SELECTOR = '[data-chord-picker]';

/** The picker's `w-80`, and the height of its twelve 20px rows with their gaps, padding and line. */
const PICKER_WIDTH = 320;
const PICKER_HEIGHT = 272;
const PICKER_GAP = 4;
const PICKER_MARGIN = 8;

/** Under the control that opened it, held inside the window. */
export function placePicker(opener: DOMRect): { left: number; top: number } {
    const farLeft = window.innerWidth - PICKER_WIDTH - PICKER_MARGIN;
    const farTop = window.innerHeight - PICKER_HEIGHT - PICKER_GAP - PICKER_MARGIN;
    return {
        left: Math.max(PICKER_MARGIN, Math.min(opener.left, farLeft)),
        top: Math.max(PICKER_MARGIN, Math.min(opener.bottom + PICKER_GAP, farTop)),
    };
}

export const PAGE_CONTROL_SELECTOR =
    'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]';

export function getContextMenuQualities(currentQuality: ChordQuality): ChordQuality[] {
    if (ADD_MENU_QUALITIES.includes(currentQuality)) {
        return ADD_MENU_QUALITIES;
    }
    return [...ADD_MENU_QUALITIES, currentQuality];
}

export type ContextMenuState =
    | { kind: 'none' }
    | { kind: 'empty'; x: number; y: number; beat: number }
    | { kind: 'chord'; x: number; y: number; event: ChordTrackEvent };

export type ChordContextMenu = Exclude<ContextMenuState, { kind: 'none' }>;

export type DragState = {
    eventId: string;
    previewBeat: number;
};

export type ActionEffects = {
    /** Runs on success or a committed error even after unmount; the argument witnesses whether a change was committed. */
    onCommitted?: (didCommit: boolean) => void;
    onSettled?: () => void;
    onApplied?: (didCommit: boolean) => void;
};

export const beatToX = (beat: number, pixelsPerBeat: number, scrollX: number): number => beat * pixelsPerBeat - scrollX;

/** The width a chip is drawn at. The pixel left free parts it from the next chip. */
export const resolveChordBlockWidth = (duration: number, pixelsPerBeat: number): number => {
    const rawWidth = duration * pixelsPerBeat;
    if (!Number.isFinite(rawWidth) || rawWidth <= 0) {
        return 0;
    }
    return Math.max(rawWidth - 1, CHORD_BLOCK_MIN_RENDER_WIDTH);
};

export const isChordBlockCulled = (x: number, width: number, viewportWidth: number): boolean =>
    x + width < -20 || x > viewportWidth + 20;

/** The options key's width, which it takes from the lane's right end while it shows. */
const OPTIONS_KEY_WIDTH = 24;
const NAME_EDGE_ROOM = 2;

type ChordNamePlacement = {
    label: string;
    /** How far the name stands from the middle of its chip. */
    offset: number;
};

type ChordNameInput = {
    chipLeft: number;
    chipWidth: number;
    /** Zero until the lane has been measured. */
    viewportWidth: number;
    fit: (innerWidth: number) => string;
    measure: (text: string) => number;
};

/** A name stays in the middle of its chip unless that puts it past the lane's left end or under the options key. */
export function placeChordName({
    chipLeft,
    chipWidth,
    viewportWidth,
    fit,
    measure,
}: ChordNameInput): ChordNamePlacement {
    const centredLabel = fit(chipWidth - NAME_EDGE_ROOM * 2);
    if (centredLabel === '' || viewportWidth <= 0) {
        return { label: centredLabel, offset: 0 };
    }

    const middle = chipLeft + chipWidth / 2;
    const clearRight = viewportWidth - OPTIONS_KEY_WIDTH;
    const halfWidth = measure(centredLabel) / 2;
    if (middle - halfWidth >= 0 && middle + halfWidth <= clearRight) {
        return { label: centredLabel, offset: 0 };
    }

    const roomLeft = Math.max(chipLeft, 0) + NAME_EDGE_ROOM;
    const roomRight = Math.min(chipLeft + chipWidth, clearRight) - NAME_EDGE_ROOM;
    const label = fit(roomRight - roomLeft);
    if (label === '') {
        return { label, offset: 0 };
    }

    const labelWidth = measure(label);
    const centredStart = middle - labelWidth / 2;
    const start = Math.min(Math.max(centredStart, roomLeft), roomRight - labelWidth);
    return { label, offset: start - centredStart };
}

/** How much of a chip is left of the next chord's chip, which is drawn over it from its start on. */
export function getUncoveredWidth(
    chipWidth: number,
    beat: number,
    starts: readonly number[],
    pixelsPerBeat: number
): number {
    const nextStart = Math.min(...starts.filter((start) => start > beat));
    return Math.max(0, Math.min(chipWidth, (nextStart - beat) * pixelsPerBeat - 1));
}

export const findChordEventAtLocalX = (
    events: readonly ChordTrackEvent[],
    localX: number,
    pixelsPerBeat: number,
    scrollX: number
): ChordTrackEvent | undefined =>
    // The later of two overlapping chords is the one drawn on top.
    events.findLast((event) => {
        const ex = beatToX(event.beat, pixelsPerBeat, scrollX);
        const ew = resolveChordBlockWidth(event.duration, pixelsPerBeat);
        // Half-open, so the pointer takes a chord only on the pixels its chip is drawn on.
        return localX >= ex && localX < ex + ew;
    });

/** The quarter beat a chord dragged this far would land on; before the drag starts, its own. */
export const getDraggedBeat = (beat: number, deltaPx: number | null, pixelsPerBeat: number): number => {
    if (deltaPx === null) {
        return beat;
    }
    return Math.max(0, Math.round((beat + deltaPx / pixelsPerBeat) * 4) / 4);
};

export const opensChordMenuFromKey = (keyboardEvent: KeyboardEvent<HTMLButtonElement>): boolean => {
    if (keyboardEvent.key === 'ContextMenu') {
        return true;
    }
    if (keyboardEvent.shiftKey && keyboardEvent.key === 'F10') {
        return true;
    }
    return keyboardEvent.key === 'Enter' || keyboardEvent.key === ' ';
};

export const resolveChordMenuAnchor = (addRef: RefObject<HTMLDivElement | null>): HTMLElement | null => {
    const activeElement = document.activeElement;
    if (
        activeElement instanceof HTMLElement &&
        activeElement.matches(PAGE_CONTROL_SELECTOR) &&
        activeElement.tabIndex >= 0
    ) {
        return activeElement;
    }
    return addRef.current?.querySelector<HTMLButtonElement>('button') ?? null;
};
