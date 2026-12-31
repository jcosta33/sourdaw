import { type RoutingEnd, type RoutingFolderRow, type RoutingModel } from './routingModel';

const LANE = 5;

export function outputsToFolder(end: RoutingEnd, folderId: string): boolean {
    return end.kind === 'folder' && end.id === folderId;
}

function orderInnermostFirst(rows: RoutingFolderRow[]): RoutingFolderRow[] {
    const ordered: RoutingFolderRow[] = [];
    const visited = new Set<string>();

    const visit = (row: RoutingFolderRow): void => {
        if (visited.has(row.track.id)) {
            return;
        }
        visited.add(row.track.id);
        for (const inner of rows) {
            if (outputsToFolder(inner.end, row.track.id)) {
                visit(inner);
            }
        }
        ordered.push(row);
    };
    for (const row of rows) {
        visit(row);
    }

    return ordered;
}

function takeFreeLane(wanted: number, taken: number[]): number {
    let x = wanted;

    // Taken lanes in rising order, so one pass clears each clash in turn.
    for (const other of taken.toSorted((first, second) => first - second)) {
        if (Math.abs(other - x) < LANE - 0.001) {
            x = other + LANE;
        }
    }

    return x;
}

/** Closes up the lanes past `from` until the furthest one stands at `limit`, keeping their order. */
function fitLanes(risers: Map<string, number>, from: number, limit: number): ReadonlyMap<string, number> {
    const furthest = Math.max(...risers.values());
    if (furthest <= limit) {
        return risers;
    }
    const squeeze = (limit - from) / (furthest - from);
    return new Map(Array.from(risers, ([id, x]) => [id, squeezeLane(x, from, squeeze)]));
}

function squeezeLane(x: number, from: number, squeeze: number): number {
    if (x <= from) {
        return x;
    }
    return from + (x - from) * squeeze;
}

/**
 * Where each folder row turns towards its own output: right of the columns that output to the folder, and
 * a lane right of every folder row it takes in. No two rows turn at one place.
 */
export function placeFolderRisers({
    model,
    lineX,
    step,
    end,
    limit,
}: {
    model: RoutingModel;
    lineX: ReadonlyMap<string, number>;
    step: number;
    end: number;
    limit: number;
}): ReadonlyMap<string, number> {
    const lastLane = end - 3;
    const risers = new Map<string, number>();

    for (const row of orderInnermostFirst(model.folderRows)) {
        const folderId = row.track.id;
        const besideColumns = model.columns
            .filter((line) => outputsToFolder(line.end, folderId))
            .map((line) => (lineX.get(line.track.id) ?? 0) + step / 2 + 3);
        // In an output cycle an inner row can still be without a riser.
        const innerRisers = model.folderRows
            .filter((inner) => outputsToFolder(inner.end, folderId))
            .flatMap((inner) => risers.get(inner.track.id) ?? []);
        const besideRisers = innerRisers.map((riser) => riser + LANE);
        const wanted = [...besideColumns, ...besideRisers];
        if (wanted.length === 0) {
            wanted.push(lastLane);
        }

        risers.set(folderId, takeFreeLane(Math.max(...wanted), Array.from(risers.values())));
    }

    return fitLanes(risers, lastLane, limit);
}
