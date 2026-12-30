import { outputsToFolder } from './folderRisers';
import { getEndY, type RoutingLayout } from './routingLayout';
import { type RoutingFolderRow, type RoutingLine, type RoutingModel } from './routingModel';

const CORNER = 5;
const FOLDER_CORNER = 4;

export type RoutingPath = { d: string; dot: { x: number; y: number } };

function takesFrom(line: RoutingLine, busId: string): boolean {
    return line.sends.has(busId) || (line.end.kind === 'bus' && line.end.id === busId);
}

/** The rails a line sends to, which it has to reach for its send blocks to stand on it. */
function getSendYs(line: RoutingLine, layout: RoutingLayout): number[] {
    const busIds = Array.from(line.sends.keys());
    return busIds.flatMap((busId) => layout.railY.get(busId) ?? []).map((railY) => railY + 0.5);
}

/** How far down a column's line runs: to its output, or past it to the lowest rail it sends to. */
export function getColumnFootY(line: RoutingLine, layout: RoutingLayout): number {
    const endY = getEndY(line.end, layout);
    return Math.max(endY, ...getSendYs(line, layout));
}

/**
 * A bus's rail is coloured from the last column that feeds it, or from further left where a folder row or a
 * feeding bus joins it, and out to any feeder on its right. It turns at its own column and goes to its output,
 * with a second stretch for the rails it sends to.
 */
export function getBusPath(bus: RoutingLine, model: RoutingModel, layout: RoutingLayout): RoutingPath {
    const x = layout.lineX.get(bus.track.id) ?? layout.end;
    const base = (layout.railY.get(bus.track.id) ?? layout.top) + 0.5;

    const getTaps = (lines: RoutingLine[]): number[] =>
        lines.filter((line) => takesFrom(line, bus.track.id)).map((line) => layout.lineX.get(line.track.id) ?? x);
    const columnTaps = getTaps(model.columns);
    const folderTurns = model.folderRows
        .filter((row) => row.end.kind === 'bus' && row.end.id === bus.track.id)
        .map((row) => layout.folderX.get(row.track.id) ?? x);
    const joins = [...getTaps(model.buses), ...folderTurns];

    const leftStarts = joins.filter((tapX) => tapX < x);
    if (columnTaps.length > 0) {
        leftStarts.push(Math.max(...columnTaps));
    }
    let start = Math.min(layout.end, x - CORNER);
    if (leftStarts.length > 0) {
        start = Math.min(...leftStarts);
    }

    const endY = getEndY(bus.end, layout);
    const corner = endY > base ? CORNER : -CORNER;
    const sendYs = getSendYs(bus, layout);
    const furthest = Math.max(x, ...columnTaps, ...joins);

    let d = `M${start} ${base}H${x - CORNER}Q${x} ${base} ${x} ${base + corner}V${endY}`;
    if (furthest > x) {
        d += `M${x - CORNER} ${base}H${furthest}`;
    }
    if (sendYs.length > 0) {
        d += `M${x} ${Math.min(base, ...sendYs)}V${Math.max(base, ...sendYs)}`;
    }

    return { d, dot: { x, y: endY } };
}

/**
 * A folder's row collects everything that outputs to the folder and turns at its riser towards the folder's
 * own output. Columns and inner folder rows join from the left, buses from the right.
 */
export function getFolderPath(row: RoutingFolderRow, model: RoutingModel, layout: RoutingLayout): RoutingPath {
    const folderId = row.track.id;
    const x = layout.folderX.get(folderId) ?? layout.end;
    const y = getEndY({ kind: 'folder', id: folderId }, layout);
    const endY = getEndY(row.end, layout);
    const corner = endY > y ? FOLDER_CORNER : -FOLDER_CORNER;

    const columnXs = model.columns
        .filter((line) => outputsToFolder(line.end, folderId))
        .map((line) => layout.lineX.get(line.track.id) ?? x);
    const innerXs = model.folderRows
        .filter((inner) => outputsToFolder(inner.end, folderId))
        .map((inner) => layout.folderX.get(inner.track.id) ?? x);
    const busXs = model.buses
        .filter((line) => outputsToFolder(line.end, folderId))
        .map((line) => layout.lineX.get(line.track.id) ?? x);

    const leftXs = [...columnXs, ...innerXs];
    const right = Math.max(x, ...busXs);
    const turn = `Q${x} ${y} ${x} ${y + corner}V${endY}`;
    const dot = { x, y: endY };

    if (leftXs.length === 0) {
        return { d: `M${right} ${y}H${x + FOLDER_CORNER}${turn}`, dot };
    }

    let d = `M${Math.min(...leftXs)} ${y}H${x - FOLDER_CORNER}${turn}`;
    if (right > x) {
        d += `M${x - FOLDER_CORNER} ${y}H${right}`;
    }

    return { d, dot };
}
