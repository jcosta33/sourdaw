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
    const start = taps.length > 0 ? Math.max(...taps) : Math.min(layout.end, x - CORNER);

    const endY = getEndY(bus.end, layout);
    const corner = endY > base ? CORNER : -CORNER;
    const sendYs = Array.from(bus.sends.keys(), (busId) => (layout.railY.get(busId) ?? base) + 0.5);

    let d = `M${start} ${base}H${x - CORNER}Q${x} ${base} ${x} ${base + corner}V${endY}`;
    if (sendYs.length > 0) {
        d += `M${x} ${Math.min(base, ...sendYs)}V${Math.max(base, ...sendYs)}`;
    }

    return { d, dot: { x, y: endY } };
}

function reachesFolder(line: RoutingLine, folderId: string, folderRows: RoutingFolderRow[]): boolean {
    const visited = new Set<string>();
    let end = line.end;

    while (end.kind === 'folder' && !visited.has(end.id)) {
        if (end.id === folderId) {
            return true;
        }
        const currentId = end.id;
        visited.add(currentId);
        const row = folderRows.find((candidate) => candidate.track.id === currentId);
        end = row ? row.end : { kind: 'master' };
    }

    return false;
}

/** A folder's row collects the lines that output to it and runs on to the folder's own output. */
export function getFolderPath(row: RoutingFolderRow, model: RoutingModel, layout: RoutingLayout): RoutingPath {
    const xs = [...model.columns, ...model.buses]
        .filter((line) => reachesFolder(line, row.track.id, model.folderRows))
        .map((line) => layout.lineX.get(line.track.id) ?? layout.end);
    const y = getEndY({ kind: 'folder', id: row.track.id }, layout);

    const x = Math.max(...xs) + layout.step / 2 + 3;
    const endY = getEndY(row.end, layout);
    const corner = endY > y ? FOLDER_CORNER : -FOLDER_CORNER;

    return {
        d: `M${Math.min(...xs)} ${y}H${x - FOLDER_CORNER}Q${x} ${y} ${x} ${y + corner}V${endY}`,
        dot: { x, y: endY },
    };
}
