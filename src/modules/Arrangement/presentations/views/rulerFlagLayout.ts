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

export const isDefaultMarkerColor = (color: string): boolean => DEFAULT_MARKER_COLORS.has(color);

export type RulerTextKind = 'name' | 'number';

export type NumberedBar = { bar: number; startBeat: number };

export type RulerFlag = {
    id: string;
    beat: number;
    name: string;
    /** Null for a default flag, which stays neutral. */
    tint: string | null;
    poleX: number;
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
    measureText: (text: string, kind: RulerTextKind) => number;
};

type PlacedMarker = { marker: Marker; poleX: number };

/** Markers in beat order; a later one on the same beat stands a cloth's width to the right. */
function placePoles(markers: readonly Marker[], pixelsPerBeat: number, scrollX: number): PlacedMarker[] {
    const sorted = sortMarkersByBeat(markers);
    let stacked = 0;

    return sorted.map((marker, index) => {
        const previous = sorted[index - 1];
        stacked = previous && isSameRulerBeat(previous.beat, marker.beat) ? stacked + 1 : 0;

        return { marker, poleX: marker.beat * pixelsPerBeat - scrollX + stacked * RULER_CLOTH_WIDTH };
    });
}

/**
 * For each pole, the nearest one to its right. Not always the next marker's: stacking on one beat can carry
 * a pole past those of later beats.
 */
function findPolesToTheRight(placed: readonly PlacedMarker[]): ReadonlyMap<number, number> {
    const poles = [...new Set(placed.map(({ poleX }) => poleX))].sort((first, second) => first - second);

    return new Map(poles.map((poleX, index) => [poleX, poles[index + 1] ?? Infinity]));
}

/** A numbered bar with the place of its number; null where the flags leave it no room. */
export type BarNumber = NumberedBar & { x: number | null; width: number };

/**
 * Each number stands beside its bar line unless a pole or a cloth would be drawn over it. It then
 * moves right past what crosses it, and is left out if that would take it to the next bar line.
 */
function placeBarNumbers(
    numberedBars: readonly NumberedBar[],
    placed: readonly PlacedMarker[],
    { pixelsPerBeat, scrollX, measureText }: Pick<RulerFlagsInput, 'pixelsPerBeat' | 'scrollX' | 'measureText'>
): BarNumber[] {
    // Left to right, so each flag passed can only push the number on towards a later one.
    const poles = placed.map(({ poleX }) => poleX).toSorted((first, second) => first - second);

    return numberedBars.map((numbered, index) => {
        const besideLine = numbered.startBeat * pixelsPerBeat - scrollX + RULER_NUMBER_INSET;
        const width = measureText(String(numbered.bar), 'number');

        let x = besideLine;
        for (const poleX of poles) {
            const clothEnd = poleX + RULER_POLE_WIDTH + RULER_CLOTH_WIDTH;
            if (poleX < x + width && clothEnd > x) {
                x = clothEnd + CLOTH_GAP;
            }
        }

        const nextBar = numberedBars[index + 1];
        const nextLineX = nextBar ? nextBar.startBeat * pixelsPerBeat - scrollX : Infinity;
        const isCrowdedOut = x !== besideLine && x + width > nextLineX;
        return { ...numbered, x: isCrowdedOut ? null : x, width };
    });
}

type NameSpan = NonNullable<RulerFlag['nameSpan']>;

/** Whether a name on this span would run into a numbered bar's line or number. */
function meetsBar(
    number: BarNumber,
    name: NameSpan,
    markerBeat: number,
    { pixelsPerBeat, scrollX }: Pick<RulerFlagsInput, 'pixelsPerBeat' | 'scrollX'>
): boolean {
    const barX = number.startBeat * pixelsPerBeat - scrollX;
    // The flag's own bar line runs under its pole; only the number can be in the way.
    const left = isSameRulerBeat(number.startBeat, markerBeat) ? number.x : barX;
    if (left === null) {
        return false;
    }
    const right = number.x === null ? barX : number.x + number.width;
    return left < name.x + name.width + NAME_CLEARANCE && right + NAME_CLEARANCE > name.x;
}

type NameRoom = Pick<RulerFlagsInput, 'sections' | 'pixelsPerBeat' | 'scrollX' | 'viewWidth' | 'measureText'> & {
    barNumbers: readonly BarNumber[];
    nextPoleX: number;
};

/** Where a marker's name goes; null where it does not fit whole, or the section band shows it already. */
function placeName({ marker, poleX }: PlacedMarker, room: NameRoom): NameSpan | null {
    const clothEnd = poleX + RULER_POLE_WIDTH + RULER_CLOTH_WIDTH;
    // A number standing right after the cloth comes before the name.
    const followed = room.barNumbers.find(({ x }) => x !== null && x >= clothEnd && x <= clothEnd + CLOTH_GAP);
    const nameX = followed && followed.x !== null ? followed.x + followed.width + NAME_CLEARANCE : clothEnd + CLOTH_GAP;

    const name = { x: nameX, width: Math.ceil(room.measureText(marker.name, 'name')) };
    const nameRight = name.x + name.width;
    const isInTheWay = room.barNumbers.some(
        (number) => number !== followed && meetsBar(number, name, marker.beat, room)
    );
    // The section band above already shows this name at this place.
    const repeatsSectionName = room.sections.some(
        (section) => isSameRulerBeat(section.startBeat, marker.beat) && section.name === marker.name
    );
    const fitsWhole =
        name.x >= 0 && nameRight <= room.viewWidth && nameRight <= room.nextPoleX - NAME_CLEARANCE && !isInTheWay;

    return fitsWhole && !repeatsSectionName ? name : null;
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
    measureText,
}: RulerFlagsInput): { flags: RulerFlag[]; barNumbers: BarNumber[]; tabStopId: string | null } {
    const placed = placePoles(markers, pixelsPerBeat, scrollX);
    const barNumbers = placeBarNumbers(numberedBars, placed, { pixelsPerBeat, scrollX, measureText });
    const isInView = ({ poleX }: PlacedMarker): boolean =>
        poleX + RULER_POLE_WIDTH + RULER_CLOTH_WIDTH >= 0 && poleX <= viewWidth;
    const active = placed.find(({ marker }) => marker.id === activeId);
    const tabStopId = (active ?? placed.find(isInView) ?? placed[0])?.marker.id ?? null;

    const polesToTheRight = findPolesToTheRight(placed);
    const flags: RulerFlag[] = [];

    for (const [index, entry] of placed.entries()) {
        const { marker, poleX } = entry;
        if (!isInView(entry) && marker.id !== tabStopId) {
            continue;
        }

        const nextPoleX = polesToTheRight.get(poleX) ?? Infinity;
        // Flags that share a pole have one place for a name, and it is the last one's.
        const isPoleShared = placed.slice(index + 1).some((later) => later.poleX === poleX);
        const room = { sections, barNumbers, nextPoleX, pixelsPerBeat, scrollX, viewWidth, measureText };
        const nameSpan = isPoleShared ? null : placeName(entry, room);

        flags.push({
            id: marker.id,
            beat: marker.beat,
            name: marker.name,
            tint: isDefaultMarkerColor(marker.color) ? null : marker.color,
            poleX,
            nameSpan,
        });
    }

    return { flags, barNumbers, tabStopId };
}
