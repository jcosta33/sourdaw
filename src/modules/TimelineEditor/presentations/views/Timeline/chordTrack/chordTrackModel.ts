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

export const CHORD_TRACK_HEADER_HEIGHT = 20;
export const CHORD_TRACK_BLOCKS_HEIGHT = 26;
export const CHORD_TRACK_LANE_HEIGHT = CHORD_TRACK_HEADER_HEIGHT + CHORD_TRACK_BLOCKS_HEIGHT;
// Deliberate 1px visibility floor at extreme zoom-out (112-bar song zoom is ~7.9px/bar).
export const CHORD_BLOCK_MIN_RENDER_WIDTH = 1;
export const CHORD_BLOCK_DIVIDER_MIN_WIDTH = 3;
export const CHORD_BLOCK_COMPACT_WIDTH_THRESHOLD = 28;
export const CHORD_BLOCK_LABEL_MIN_WIDTH = 18;

/**
 * oklch-based colors per root note — muted and metallic to match
 * the deep-black theme, with enough saturation to be distinguishable.
 */
const ROOT_COLORS = [
    'oklch(0.42 0.08 250)', // C  - steel blue
    'oklch(0.38 0.08 280)', // C# - indigo
    'oklch(0.38 0.08 300)', // D  - violet
    'oklch(0.38 0.08 320)', // D# - purple
    'oklch(0.40 0.08 350)', // E  - rose
    'oklch(0.40 0.08 25)', // F  - red/coral
    'oklch(0.42 0.08 55)', // F# - orange
    'oklch(0.42 0.08 80)', // G  - amber
    'oklch(0.42 0.08 100)', // G# - gold
    'oklch(0.38 0.08 150)', // A  - emerald
    'oklch(0.38 0.08 175)', // A# - teal
    'oklch(0.40 0.08 200)', // B  - cyan
] as const;

export const chordRootColor = (root: number): string => ROOT_COLORS[root % ROOT_COLORS.length] ?? ROOT_COLORS[0];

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

export const resolveChordBlockWidth = (duration: number, pixelsPerBeat: number): number => {
    const rawWidth = duration * pixelsPerBeat;
    if (!Number.isFinite(rawWidth) || rawWidth <= 0) {
        return 0;
    }
    return Math.max(rawWidth, CHORD_BLOCK_MIN_RENDER_WIDTH);
};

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
        const ew = resolveChordBlockWidth(event.duration, pixelsPerBeat);
        return localX >= ex && localX <= ex + ew;
    });
