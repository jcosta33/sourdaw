import { placeFolderRisers } from './folderRisers';
import { type RoutingEnd, type RoutingLine, type RoutingModel } from './routingModel';

export const LABEL_WIDTH = 112;
export const MASTER_HEIGHT = 21;
export const FOLDER_ROW_HEIGHT = 17;
export const BUS_PITCH = 17;

/** How far down its row a folder's line runs. */
const FOLDER_ROW_LINE = 8;
const MIN_COLUMN_STEP = 20.5;
const GROUP_GAP = 8;
const NAME_SPACING = 12.9;
const MAX_NAME_LENGTH = 150;
const MIN_RAIL = 18;
const MAX_RAIL = 96;
const BLOCK_RANGE_DB = 30;
const MAX_BLOCK_HEIGHT = 56;

export type MeasureText = (text: string) => number;

export type RoutingLayout = {
    width: number;
    height: number;
    step: number;
    turnDegrees: number;
    /** Where the rails begin; the names stand above it. */
    top: number;
    rail: number;
    /** Where the bus lines begin, to the right of the last column. */
    end: number;
    masterY: number;
    lineX: ReadonlyMap<string, number>;
    railY: ReadonlyMap<string, number>;
    folderY: ReadonlyMap<string, number>;
    /** Where each folder row turns towards its output. */
    folderX: ReadonlyMap<string, number>;
    names: ReadonlyMap<string, string>;
};

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function fitName(text: string, longest: number, measure: MeasureText): string {
    if (measure(text) <= longest) {
        return text;
    }
    const characters = Array.from(graphemes.segment(text), ({ segment }) => segment);
    let cut = text;
    while (characters.length > 0 && measure(`${cut}…`) > longest) {
        characters.pop();
        cut = characters.join('').trimEnd();
    }
    return `${cut}…`;
}

function countGroupBreaks(columns: RoutingLine[]): number {
    return columns.filter((line, position) => position > 0 && line.group !== columns[position - 1]?.group).length;
}

/** How far apart the columns stand when they share the width. */
function getSpreadStep({ columns, buses }: RoutingModel, width: number): number {
    const gaps = GROUP_GAP * countGroupBreaks(columns);
    const room = width - LABEL_WIDTH - 14 - 12 - buses.length * BUS_PITCH - 6 - gaps;
    let spread = 0;
    if (columns.length > 0) {
        spread = room / (columns.length - 0.5);
    }
    return Math.max(MIN_COLUMN_STEP, spread);
}

/** The lines at one column distance, with the angle of the names and each name cut to fit it. */
function placeColumns({ columns, buses }: RoutingModel, step: number, measure: MeasureText) {
    const lineX = new Map<string, number>();
    let x = LABEL_WIDTH + 14;

    for (const [position, line] of columns.entries()) {
        if (position > 0 && line.group !== columns[position - 1]?.group) {
            x += GROUP_GAP;
        }
        lineX.set(line.track.id, x);
        x += step;
    }

    const end = x - step / 2 + 6;
    for (const [position, line] of buses.entries()) {
        lineX.set(line.track.id, end + (buses.length - position) * BUS_PITCH);
    }

    const turn = Math.asin(NAME_SPACING / step);
    const longest = Math.min(MAX_NAME_LENGTH, 78 / Math.sin(turn) - 8);
    const names = new Map(columns.map((line) => [line.track.id, fitName(line.label, longest, measure)]));

    return { step, turn, end, lineX, names };
}

/** How far right a column's slanted name reaches. */
function getNameReach(
    line: RoutingLine,
    { lineX, names, turn }: ReturnType<typeof placeColumns>,
    measure: MeasureText
): number {
    return (lineX.get(line.track.id) ?? 0) + measure(names.get(line.track.id) ?? '') * Math.cos(turn) + 8;
}

/**
 * Shares the width between the columns, then closes them up if a name sticks out. A column moves left by the
 * change in distance once for each column before it, and its name only gets steeper and no longer, so one
 * more placement is enough unless the columns reach their least distance.
 */
function fitColumns(model: RoutingModel, width: number, measure: MeasureText) {
    const spread = placeColumns(model, getSpreadStep(model, width), measure);

    const drops = model.columns.map((line, position) => {
        if (position === 0) {
            return 0;
        }
        const overflow = Math.floor(getNameReach(line, spread, measure)) - width;
        return overflow / position;
    });
    const drop = Math.max(0, ...drops);
    if (drop === 0) {
        return spread;
    }

    return placeColumns(model, Math.max(MIN_COLUMN_STEP, spread.step - drop), measure);
}

export function layoutRouting({
    model,
    width,
    height,
    measure,
}: {
    model: RoutingModel;
    width: number;
    height: number;
    measure: MeasureText;
}): RoutingLayout {
    const { columns, buses, folderRows } = model;
    const placed = fitColumns(model, width, measure);
    const { step, turn, end, lineX, names } = placed;

    const nameWidths = Array.from(names.values(), measure);
    const namesHeight = Math.ceil(Math.max(0, ...nameWidths) * Math.sin(turn) + 20);
    const rowsHeight = folderRows.length * FOLDER_ROW_HEIGHT + MASTER_HEIGHT;
    const contentHeight = Math.max(height, namesHeight + rowsHeight + buses.length * MIN_RAIL);

    const sharedRail = Math.floor((contentHeight - namesHeight - rowsHeight) / Math.max(1, buses.length));
    const rail = Math.min(MAX_RAIL, sharedRail);
    const top = contentHeight - rowsHeight - rail * buses.length;

    const nameReach = columns.map((line) => getNameReach(line, placed, measure));
    const busReach = end + buses.length * BUS_PITCH + 12;

    // Short of the first bus line, or inside the margin when there is none.
    let riserLimit = end + 8;
    if (buses.length > 0) {
        riserLimit = end + BUS_PITCH - 3;
    }

    return {
        width: Math.max(width, Math.floor(busReach), Math.floor(Math.max(0, ...nameReach))),
        height: contentHeight,
        step,
        turnDegrees: (turn * 180) / Math.PI,
        top,
        rail,
        end,
        masterY: contentHeight - 12,
        lineX,
        railY: new Map(buses.map((line, position) => [line.track.id, top + rail * (position + 1) - 4])),
        folderY: new Map(
            folderRows.map((row, position) => [
                row.track.id,
                contentHeight - MASTER_HEIGHT - (folderRows.length - position) * FOLDER_ROW_HEIGHT + FOLDER_ROW_LINE,
            ])
        ),
        folderX: placeFolderRisers({ model, lineX, step, end, limit: riserLimit }),
        names,
    };
}

/**
 * Lays the drawing out for a panel `width` wide, whose scroller is `innerWidth` wide inside its vertical bar.
 * A drawing that scrolls down is laid out again in that inner width, no shorter than before, so that the bar
 * stays. One already wider than the panel keeps its width, and is reached by scrolling.
 */
export function layoutInPanel({
    model,
    width,
    innerWidth,
    height,
    measure,
}: {
    model: RoutingModel;
    width: number;
    innerWidth: number;
    height: number;
    measure: MeasureText;
}): { layout: RoutingLayout; panelWidth: number } {
    const layout = layoutRouting({ model, width, height, measure });
    if (layout.height <= height || layout.width > width) {
        return { layout, panelWidth: width };
    }

    const beside = layoutRouting({ model, width: innerWidth, height: layout.height, measure });
    return { layout: beside, panelWidth: innerWidth };
}

/** The top of the folder row whose line runs at `lineY`. */
export function getFolderRowTop(lineY: number): number {
    return lineY - FOLDER_ROW_LINE;
}

/** Whether the names can stay put with a rail and Master still showing below them. */
export function canPinNames(layout: RoutingLayout, panelHeight: number, busCount: number): boolean {
    const oneRail = busCount > 0 ? layout.rail : 0;
    return panelHeight - (layout.top - 2) >= oneRail + MASTER_HEIGHT;
}

/** Where a line that goes to `end` stops. */
export function getEndY(end: RoutingEnd, { railY, folderY, masterY }: RoutingLayout): number {
    if (end.kind === 'bus') {
        return (railY.get(end.id) ?? masterY) + 0.5;
    }
    if (end.kind === 'folder') {
        return folderY.get(end.id) ?? masterY;
    }
    return masterY;
}

/** A send block's height covers −30 to 0 dB. */
export function getBlockHeight(level: number, rail: number): number {
    const share = Math.min(1, (20 * Math.log10(level) + BLOCK_RANGE_DB) / BLOCK_RANGE_DB);
    return Math.max(3, share * Math.min(MAX_BLOCK_HEIGHT, rail - 5));
}
