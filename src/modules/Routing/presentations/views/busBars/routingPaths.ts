import { outputsToFolder } from './folderRisers';
import { getEndY, type RoutingLayout } from './routingLayout';
import { type RoutingFolderRow, type RoutingLine, type RoutingModel } from './routingModel';

const CORNER = 5;
const FOLDER_CORNER = 4;

export type RoutingPath = { d: string; dot: { x: number; y: number } };

function takesFrom(line: RoutingLine, busId: string): boolean {
    return line.sends.has(busId) || (line.end.kind === 'bus' && line.end.id === busId);
}

/**
 * A bus runs along its rail from the last line that reaches it, turns at its own column and goes to its
 * output, with a second stretch for the rails it sends to.
 */
export function getBusPath(bus: RoutingLine, model: RoutingModel, layout: RoutingLayout): RoutingPath {
    const x = layout.lineX.get(bus.track.id) ?? layout.end;
    const base = (layout.railY.get(bus.track.id) ?? layout.top) + 0.5;
    const reaching = [...model.columns, ...model.buses].filter((line) => takesFrom(line, bus.track.id));
    const taps = reaching.map((line) => layout.lineX.get(line.track.id) ?? x).filter((tapX) => tapX < x);
    let start = Math.min(layout.end, x - CORNER);
    if (taps.length > 0) {
        start = Math.max(...taps);
    }

    const endY = getEndY(bus.end, layout);
    const corner = endY > base ? CORNER : -CORNER;
    const sendYs = Array.from(bus.sends.keys(), (busId) => (layout.railY.get(busId) ?? base) + 0.5);

    let d = `M${start} ${base}H${x - CORNER}Q${x} ${base} ${x} ${base + corner}V${endY}`;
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
