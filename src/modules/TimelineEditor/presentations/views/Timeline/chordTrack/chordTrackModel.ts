import { NOTE_NAMES } from '#/utils/noteNames';

export const ROOT_NAMES = NOTE_NAMES;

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

/** Where the chord picker's next chord goes: after the last one, else at the start. */
export function getNextChordBeat(events: readonly ChordTrackEvent[]): number {
    const lastEvent = events.at(-1);
    return lastEvent ? lastEvent.beat + lastEvent.duration : 0;
}

/** Chord qualities offered in the quick-add menu. */
export const ADD_MENU_QUALITIES: ChordQuality[] = ['major', 'minor', '7', 'maj7', 'min7', 'dim', 'sus4'];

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
    onSettled?: () => void;
    onApplied?: () => void;
};

export const beatToX = (beat: number, pixelsPerBeat: number, scrollX: number): number => beat * pixelsPerBeat - scrollX;

export const isChordBlockCulled = (x: number, width: number, viewportWidth: number): boolean =>
    x + width < -20 || x > viewportWidth + 20;

export const findChordEventAtLocalX = (
    events: readonly ChordTrackEvent[],
    localX: number,
    pixelsPerBeat: number,
    scrollX: number
): ChordTrackEvent | undefined =>
    events.find((event) => {
        const ex = beatToX(event.beat, pixelsPerBeat, scrollX);
        const ew = event.duration * pixelsPerBeat;
        return localX >= ex && localX <= ex + ew;
    });
