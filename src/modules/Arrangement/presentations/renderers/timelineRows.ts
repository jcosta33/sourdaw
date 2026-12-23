/** Row facts both timeline renderers draw from. */

const TRACK_KIND_LABELS: Record<string, string> = {
    audio: 'AUDIO',
    midi: 'MIDI',
    bus: 'BUS',
    master: 'MASTER',
    folder: 'FOLDER',
};

export const EMPTY_TRACK_HINT = 'Drop audio/MIDI here or use Draw tool';

/**
 * The words of a row say it is muted, so that colour is not the only sign. They come first, so
 * that fitting a long name into a narrow row never cuts them.
 */
function mutedPrefix(muted: boolean): string {
    return muted ? 'MUTED  ·  ' : '';
}

export function emptyTrackTitle(track: { name: string; kind: string; muted: boolean }): string {
    return `${mutedPrefix(track.muted)}${track.name}  ·  ${TRACK_KIND_LABELS[track.kind] ?? ''}`;
}

export function folderRowTitle(track: { name: string; muted: boolean }): string {
    return `${mutedPrefix(track.muted)}${track.name.toUpperCase()}`;
}

/** A selected row keeps its ground and is marked by a line along its top and along its bottom. */
export const SELECTED_ROW_LINE_ALPHA = 0.35;
export const SELECTED_ROW_LINE_CSS_PX = 1;
export const PLAYHEAD_HALF_HEAD = 4;
export const PLAYHEAD_HEAD_HEIGHT = 6;
/** The dashed ends of the loop range, in the tertiary text ink. */
export const LOOP_EDGE_ALPHA = 0.4;
export const TAKE_ROW_HEIGHT = 16;
export const TAKE_FILL_ALPHA = { selected: 0.08, unselected: 0.03 };
export const TAKE_BORDER_ALPHA = { selected: 0.2, unselected: 0.08 };
export const COMP_REGION_ALPHA = 0.12;
