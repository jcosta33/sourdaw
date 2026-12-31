/**
 * What keeps the edges and numbers of overlapping bars readable: each is set off from the bodies behind
 * it by the lane's colour. Only bars that overlap in x are ever compared with each other.
 */
import { type MidiNote } from '../../views/AutomationLane/notePropertyLane/notePropertyLaneModel';
import { type NotePalette } from '../pianoRoll/notePalette';

export const CAP_HEIGHT = 2;
const SEPARATOR = 1;
const NUMBER_GAP = 4;
/** The height of the figures at the numbers' 11px. */
const NUMBER_HEIGHT = 8;
const NUMBER_MIN_BAR_WIDTH = 24;

export type LaneBar = {
    note: MidiNote;
    left: number;
    width: number;
    top: number;
    value: number;
    selected: boolean;
    palette: NotePalette;
};

/** For each bar, the other bars it shares some x with. */
export type BarNeighbours = ReadonlyMap<LaneBar, readonly LaneBar[]>;

type Box = { left: number; top: number; right: number; bottom: number };

type BarNumber = {
    text: string;
    /** The centre and baseline to draw the text at. */
    x: number;
    y: number;
    /** The number and a margin around it. */
    plate: Box;
    /** Whether a body lies behind the number, which then needs the plate under it. */
    isOverBody: boolean;
    selected: boolean;
};

// From the bottom up, by whether a bar is selected: painting goes through the layers in turn and a press
// searches them from the top, each in stored order. The selection is on top, so that no other bar of the
// same stretch covers what shows it.
const SELECTED_LAYERS = [false, true] as const;

export const inPaintOrder = (bars: readonly LaneBar[]): LaneBar[] =>
    SELECTED_LAYERS.flatMap((layer) => bars.filter((bar) => bar.selected === layer));

/** The item painted over every other that matches, found without ordering them all. */
export const findPaintedOnTop = <TItem>(
    items: readonly TItem[],
    isSelected: (item: TItem) => boolean,
    matches: (item: TItem) => boolean
): TItem | null => {
    for (const layer of SELECTED_LAYERS.toReversed()) {
        const found = items.findLast((item) => isSelected(item) === layer && matches(item));
        if (found !== undefined) {
            return found;
        }
    }
    return null;
};

// A value of 0 has no body, so its edge stays inside the lane to show the note.
export const edgeTopOf = (bar: LaneBar, height: number): number => Math.min(bar.top, height - CAP_HEIGHT);

export const findNeighbours = (bars: readonly LaneBar[]): BarNeighbours => {
    const byLeft = bars.toSorted((alpha, beta) => alpha.left - beta.left);
    const neighbours = new Map<LaneBar, LaneBar[]>(byLeft.map((bar) => [bar, []]));
    for (const [index, bar] of byLeft.entries()) {
        for (let next = index + 1; next < byLeft.length; next++) {
            const other = byLeft[next];
            // Sorted by their left edges, so no later bar reaches back into this one either.
            if (other === undefined || other.left >= bar.left + bar.width) {
                break;
            }
            neighbours.get(bar)?.push(other);
            neighbours.get(other)?.push(bar);
        }
    }
    return neighbours;
};

type DrawSeparatorsInput = {
    ctx: CanvasRenderingContext2D;
    bar: LaneBar;
    neighbours: readonly LaneBar[];
    height: number;
};

/**
 * The rows directly above and below a bar's edge, over the stretch where another bar's body reaches
 * them. A bar with no other body behind its edge gets none.
 */
export const drawSeparators = ({ ctx, bar, neighbours, height }: DrawSeparatorsInput): void => {
    const edgeTop = edgeTopOf(bar, height);
    const below = edgeTop + CAP_HEIGHT;
    for (const other of neighbours) {
        const left = Math.max(bar.left, other.left);
        const width = Math.min(bar.left + bar.width, other.left + other.width) - left;
        if (other.top < edgeTop) {
            ctx.fillRect(left, edgeTop - SEPARATOR, width, SEPARATOR);
        }
        if (other.top < below + SEPARATOR) {
            ctx.fillRect(left, below, width, SEPARATOR);
        }
    }
};

const touches = (first: Box, second: Box): boolean =>
    first.left <= second.right &&
    second.left <= first.right &&
    first.top <= second.bottom &&
    second.top <= first.bottom;

const edgeBox = (bar: LaneBar, height: number): Box => {
    const top = edgeTopOf(bar, height);
    return { left: bar.left, top, right: bar.left + bar.width, bottom: top + CAP_HEIGHT };
};

const numberFor = (bar: LaneBar, neighbours: readonly LaneBar[], digitAdvance: number): BarNumber => {
    const text = String(Math.round(bar.value));
    const x = bar.left + bar.width / 2;
    const y = bar.top - NUMBER_GAP;
    const half = (text.length * digitAdvance) / 2 + SEPARATOR;
    const plate = { left: x - half, top: y - NUMBER_HEIGHT - SEPARATOR, right: x + half, bottom: y + SEPARATOR };
    const isOverBody = neighbours.some(
        (other) => other.top < plate.bottom && other.left < plate.right && plate.left < other.left + other.width
    );
    return { text, x, y, plate, isOverBody, selected: bar.selected };
};

type PlaceNumbersInput = {
    bars: readonly LaneBar[];
    neighbours: BarNeighbours;
    height: number;
    /** The width every digit is drawn in. */
    digitAdvance: number;
};

/**
 * The numbers there is room for: none that would touch a number already placed, or that has a higher
 * edge anywhere from its top down to its own edge, where it would read as that edge's value. Equal
 * values that start together share one. Selected bars choose first, then those drawn last.
 */
export const placeNumbers = ({ bars, neighbours, height, digitAdvance }: PlaceNumbersInput): BarNumber[] => {
    const byPriority = inPaintOrder(bars).toReversed();
    const placed = new Map<LaneBar, BarNumber>();
    const shown = new Set<string>();

    for (const bar of byPriority) {
        const around = neighbours.get(bar) ?? [];
        const number = numberFor(bar, around, digitAdvance);
        const chordValue = `${bar.note.startBeat} ${number.text}`;
        if (bar.width < NUMBER_MIN_BAR_WIDTH || shown.has(chordValue)) {
            continue;
        }
        const room = { ...number.plate, bottom: edgeTopOf(bar, height) };
        const isCrowded = around.some((other) => {
            const otherNumber = placed.get(other);
            if (otherNumber !== undefined && touches(number.plate, otherNumber.plate)) {
                return true;
            }
            const edge = edgeBox(other, height);
            return edge.top < room.bottom && touches(room, edge);
        });
        if (!isCrowded) {
            placed.set(bar, number);
            shown.add(chordValue);
        }
    }

    return [...placed.values()];
};
