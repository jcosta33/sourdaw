import { MARKER_COLOR_PRESETS, SECTION_COLORS } from './ColorPalette';

export type Marker = {
    id: string;
    beat: number;
    name: string;
    color: string;
};

export type ArrangementSection = {
    id: string;
    startBeat: number;
    endBeat: number;
    name: string;
    color: string;
};

export function createMarker(beat: number, name: string): Marker {
    return {
        // Full UUID: a truncated prefix invites collisions on this busy-session path.
        id: `marker-${crypto.randomUUID()}`,
        beat,
        name,
        color: MARKER_COLOR_PRESETS[0],
    };
}

export function createSection(startBeat: number, endBeat: number, name: string): ArrangementSection {
    return {
        id: `section-${crypto.randomUUID()}`,
        startBeat,
        endBeat,
        name,
        color: SECTION_COLORS[0],
    };
}
