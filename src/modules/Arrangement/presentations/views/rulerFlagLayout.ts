/** Where the ruler puts flags, bar numbers and marker names, so its canvas and its buttons agree. */

import { MARKER_COLOR_PRESETS } from '../../models/ColorPalette';
import { type ArrangementSection, type Marker } from '../../models/Marker';

/** A bar number starts 4px right of its 1px bar line. */
export const RULER_NUMBER_INSET = 5;
export const RULER_POLE_WIDTH = 1;
export const RULER_CLOTH_WIDTH = 7;
/** Between a cloth and what follows it. */
const CLOTH_GAP = 3;
/** Free room a name leaves before the next pole, bar number or bar line. */
const NAME_CLEARANCE = 4;
/** A marker this close to a bar line stands on it. */
const SAME_BEAT = 1e-6;

/** The colours a marker is given when nobody picks one: a new marker's, and a project template's. */
const DEFAULT_MARKER_COLORS: ReadonlySet<string> = new Set([MARKER_COLOR_PRESETS[0], MARKER_COLOR_PRESETS[4]]);

export type RulerTextKind = 'name' | 'number';

export type NumberedBar = { bar: number; startBeat: number };

export type RulerFlag = {
    id: string;
    beat: number;
    name: string;
    /** Null for a default flag, which stays neutral. */
    tint: string | null;
    poleX: number;
    /** Where the number of the bar this flag stands on is drawn, right of its cloth. */
    numberX: number | null;
    /** The name after the number or the cloth; null where it does not fit whole. */
    nameSpan: { x: number; width: number } | null;
};

export const isSameRulerBeat = (first: number, second: number): boolean => Math.abs(first - second) < SAME_BEAT;

export const sortMarkersByBeat = (markers: readonly Marker[]): Marker[] =>
    markers.toSorted((first, second) => first.beat - second.beat);

type RulerFlagsInput = {
    markers: readonly Marker[];
    sections: readonly ArrangementSection[];
    numberedBars: readonly NumberedBar[];
    pixelsPerBeat: number;
    scrollX: number;
    viewWidth: number;
    /** The flag that last held the keyboard; it is laid out even out of view. */
    activeId: string | null;
    /** The flag that has focus, which a press on another leaves in place; it stays laid out too. */
    focusedId: string | null;
    measureText: (text: string, kind: RulerTextKind) => number;
};

type PlacedMarker = { marker: Marker; poleX: number; endsBeat: boolean };

/** Markers in beat order; a later one on the same beat stands a cloth's width to the right. */
function placePoles(markers: readonly Marker[], pixelsPerBeat: number, scrollX: number): PlacedMarker[] {
    const sorted = sortMarkersByBeat(markers);
    let stacked = 0;

    return sorted.map((marker, index) => {
        const previous = sorted[index - 1];
        const next = sorted[index + 1];
        stacked = previous && isSameRulerBeat(previous.beat, marker.beat) ? stacked + 1 : 0;

        return {
            marker,
            poleX: marker.beat * pixelsPerBeat - scrollX + stacked * RULER_CLOTH_WIDTH,
            endsBeat: !next || !isSameRulerBeat(next.beat, marker.beat),
        };
    });
}

/** Every flag in view, always in the order cloth, bar number, name, and the one that takes Tab. */
export function getRulerFlags({
    markers,
    sections,
    numberedBars,
    pixelsPerBeat,
    scrollX,
    viewWidth,
    activeId,
    focusedId,
    measureText,
}: RulerFlagsInput): { flags: RulerFlag[]; tabStopId: string | null } {
    const placed = placePoles(markers, pixelsPerBeat, scrollX);
    const isInView = ({ poleX }: PlacedMarker): boolean =>
        poleX + RULER_POLE_WIDTH + RULER_CLOTH_WIDTH >= 0 && poleX <= viewWidth;
    const active = placed.find(({ marker }) => marker.id === activeId);
    const tabStopId = (active ?? placed.find(isInView) ?? placed[0])?.marker.id ?? null;

    /** How far right a number moved by an earlier flag reaches. */
    let takenUpTo = -Infinity;
    const flags: RulerFlag[] = [];

    for (const [index, entry] of placed.entries()) {
        const { marker, poleX, endsBeat } = entry;
        if (!isInView(entry) && marker.id !== tabStopId && marker.id !== focusedId) {
            continue;
        }

        const clothEnd = poleX + RULER_POLE_WIDTH + RULER_CLOTH_WIDTH;
        const ownBar = numberedBars.find((bar) => isSameRulerBeat(bar.startBeat, marker.beat));
        let numberX: number | null = null;
        let nameX = clothEnd + CLOTH_GAP;
        if (ownBar && endsBeat) {
            numberX = clothEnd + CLOTH_GAP;
            nameX = numberX + measureText(String(ownBar.bar), 'number') + NAME_CLEARANCE;
        }

        const width = Math.ceil(measureText(marker.name, 'name'));
        const nameRight = nameX + width;
        const nextPoleX = placed[index + 1]?.poleX ?? Infinity;
        const meetsBar = numberedBars.some((bar) => {
            if (isSameRulerBeat(bar.startBeat, marker.beat)) {
                return false;
            }
            const barX = bar.startBeat * pixelsPerBeat - scrollX;
            const numberRight = barX + RULER_NUMBER_INSET + measureText(String(bar.bar), 'number');
            return barX < nameRight + NAME_CLEARANCE && numberRight + NAME_CLEARANCE > nameX;
        });
        // The section band above already shows this name at this place.
        const repeatsSectionName = sections.some(
            (section) => isSameRulerBeat(section.startBeat, marker.beat) && section.name === marker.name
        );
        const fitsWhole =
            nameX >= 0 &&
            nameRight <= viewWidth &&
            nameRight <= nextPoleX - NAME_CLEARANCE &&
            nameX >= takenUpTo + NAME_CLEARANCE &&
            !meetsBar;

        if (ownBar && numberX !== null) {
            takenUpTo = numberX + measureText(String(ownBar.bar), 'number');
        }

        flags.push({
            id: marker.id,
            beat: marker.beat,
            name: marker.name,
            tint: DEFAULT_MARKER_COLORS.has(marker.color) ? null : marker.color,
            poleX,
            numberX,
            nameSpan: fitsWhole && !repeatsSectionName ? { x: nameX, width } : null,
        });
    }

    return { flags, tabStopId };
}
