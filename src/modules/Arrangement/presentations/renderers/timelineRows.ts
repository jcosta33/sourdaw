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

export const SELECTED_ROW_ALPHA = 0.82;
export const LOOP_TINT_ALPHA = 0.05;
export const PLAYHEAD_HALF_HEAD = 4;
export const PLAYHEAD_HEAD_HEIGHT = 6;
export const TAKE_ROW_HEIGHT = 16;
export const TAKE_FILL_ALPHA = { selected: 0.08, unselected: 0.03 };
export const TAKE_BORDER_ALPHA = { selected: 0.2, unselected: 0.08 };
export const COMP_REGION_ALPHA = 0.12;
