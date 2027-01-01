import { type BranchRecord } from '../../stores/branchStore';

export type LineageDot = {
    cx: number;
    cy: number;
};

export type BranchLineageGraph = {
    width: number;
    height: number;
    dimPaths: string[];
    litPaths: string[];
    dimDots: LineageDot[];
    litDots: LineageDot[];
};

export type MergeBranchOutcome = {
    tracksAdded: number;
    documentsMerged: number;
    documentsNew: number;
};

export type MergeBranchNotice = {
    level: 'info' | 'success';
    message: string;
};

const GRAPH_WIDTH = 176;
const ROW_HEIGHT = 56;
const ROW_CENTER_Y = 28;
const START_X = 12;
const END_X = 146;
const CORNER_RADIUS = 10;

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function rowY(index: number): number {
    return ROW_CENTER_Y + index * ROW_HEIGHT;
}

function buildSplitCurvePath(input: { x: number; yParent: number; yChild: number; endX: number }): string {
    const { x, yParent, yChild, endX } = input;
    if (yChild > yParent) {
        const turnY = yChild - CORNER_RADIUS;
        return `M${x} ${yParent}V${turnY}Q${x} ${yChild} ${x + CORNER_RADIUS} ${yChild}H${endX}`;
    }
    if (yChild < yParent) {
        const turnY = yChild + CORNER_RADIUS;
        return `M${x} ${yParent}V${turnY}Q${x} ${yChild} ${x + CORNER_RADIUS} ${yChild}H${endX}`;
    }
    return `M${x} ${yChild}H${endX}`;
}

function resolveSplitPositions(count: number): number[] {
    if (count <= 0) {
        return [];
    }
    if (count === 1) {
        return [64];
    }
    if (count === 2) {
        return [46, 88];
    }
    if (count === 3) {
        return [46, 84, 112];
    }
    const minX = 36;
    const maxX = 124;
    const positions: number[] = [];
    for (let index = 0; index < count; index += 1) {
        positions.push(Math.round(minX + (index * (maxX - minX)) / (count - 1)));
    }
    return positions;
}

function resolveParentIndices(branches: readonly BranchRecord[]): number[] {
    const indexById = new Map<string, number>();
    for (let index = 0; index < branches.length; index += 1) {
        indexById.set(branches[index].branchId, index);
    }

    const parentIndices: number[] = [];
    for (let index = 0; index < branches.length; index += 1) {
        if (index === 0) {
            parentIndices.push(-1);
            continue;
        }
        const sourceId = branches[index].sourceBranchId;
        let resolved: number | undefined;
        if (sourceId !== null) {
            resolved = indexById.get(sourceId);
        }
        if (resolved === undefined || resolved === index) {
            parentIndices.push(0);
        } else {
            parentIndices.push(resolved);
        }
    }
    return parentIndices;
}

function compareByCreatedAtThenIndex(branches: readonly BranchRecord[], left: number, right: number): number {
    const timeDelta = branches[left].createdAt - branches[right].createdAt;
    if (timeDelta !== 0) {
        return timeDelta;
    }
    return left - right;
}

function pickNextUnplacedBranch(
    branches: readonly BranchRecord[],
    parentIndices: readonly number[],
    placed: ReadonlySet<number>
): number {
    let bestReady = -1;
    let bestFallback = -1;

    for (let index = 1; index < branches.length; index += 1) {
        if (placed.has(index)) {
            continue;
        }
        if (bestFallback === -1 || compareByCreatedAtThenIndex(branches, index, bestFallback) < 0) {
            bestFallback = index;
        }
        if (placed.has(parentIndices[index])) {
            if (bestReady === -1 || compareByCreatedAtThenIndex(branches, index, bestReady) < 0) {
                bestReady = index;
            }
        }
    }

    return bestReady === -1 ? bestFallback : bestReady;
}

function computeSplitXByRow(branches: readonly BranchRecord[], parentIndices: readonly number[]): number[] {
    const splitXByRow = new Array<number>(branches.length).fill(START_X);
    const positions = resolveSplitPositions(branches.length - 1);
    const placed = new Set<number>([0]);

    for (let slot = 0; slot < positions.length; slot += 1) {
        const nextIndex = pickNextUnplacedBranch(branches, parentIndices, placed);
        if (nextIndex === -1) {
            break;
        }
        placed.add(nextIndex);
        splitXByRow[nextIndex] = positions[slot];
    }

    return splitXByRow;
}

function collectActiveChain(activeIndex: number, parentIndices: readonly number[]): number[] {
    const reversed: number[] = [];
    const seen = new Set<number>();
    let current = activeIndex;

    while (current >= 0 && !seen.has(current)) {
        seen.add(current);
        reversed.push(current);
        current = parentIndices[current];
    }

    if (reversed[reversed.length - 1] !== 0) {
        reversed.push(0);
    }

    return reversed.reverse();
}

function appendDots(input: {
    branches: readonly BranchRecord[];
    parentIndices: readonly number[];
    splitXByRow: readonly number[];
    litEndByRow: ReadonlyMap<number, number>;
    activeIndex: number;
    dimDots: LineageDot[];
    litDots: LineageDot[];
}): void {
    const { branches, parentIndices, splitXByRow, litEndByRow, activeIndex, dimDots, litDots } = input;
    litDots.push({ cx: START_X, cy: rowY(0) });

    for (let index = 1; index < branches.length; index += 1) {
        const parentIndex = parentIndices[index];
        const splitX = splitXByRow[index];
        const parentLitEnd = litEndByRow.get(parentIndex);
        const dot: LineageDot = { cx: splitX, cy: rowY(parentIndex) };
        if (parentLitEnd !== undefined && splitX <= parentLitEnd) {
            litDots.push(dot);
        } else {
            dimDots.push(dot);
        }
    }

    for (let index = 0; index < branches.length; index += 1) {
        const endDot: LineageDot = { cx: END_X, cy: rowY(index) };
        if (index === activeIndex) {
            litDots.push(endDot);
        } else {
            dimDots.push(endDot);
        }
    }
}

export function buildBranchLineageGraph(
    branches: readonly BranchRecord[],
    activeBranchId: string
): BranchLineageGraph {
    if (branches.length === 0) {
        return { width: GRAPH_WIDTH, height: 0, dimPaths: [], litPaths: [], dimDots: [], litDots: [] };
    }

    const parentIndices = resolveParentIndices(branches);
    const splitXByRow = computeSplitXByRow(branches, parentIndices);
    const foundActiveIndex = branches.findIndex((branch) => branch.branchId === activeBranchId);
    const activeIndex = foundActiveIndex === -1 ? 0 : foundActiveIndex;
    const activeChain = collectActiveChain(activeIndex, parentIndices);

    const litEndByRow = new Map<number, number>();
    for (let pos = 0; pos < activeChain.length; pos += 1) {
        const row = activeChain[pos];
        let litEnd = END_X;
        if (pos + 1 < activeChain.length) {
            litEnd = splitXByRow[activeChain[pos + 1]];
        }
        litEndByRow.set(row, litEnd);
    }

    const dimPaths: string[] = [];
    const litPaths: string[] = [];
    const rootLitEnd = litEndByRow.get(0) ?? END_X;
    litPaths.push(`M${START_X} ${rowY(0)}H${rootLitEnd}`);
    if (rootLitEnd < END_X) {
        dimPaths.push(`M${rootLitEnd} ${rowY(0)}H${END_X}`);
    }

    for (let index = 1; index < branches.length; index += 1) {
        const parentIndex = parentIndices[index];
        const splitX = splitXByRow[index];
        const litEnd = litEndByRow.get(index);
        if (litEnd === undefined) {
            dimPaths.push(
                buildSplitCurvePath({ x: splitX, yParent: rowY(parentIndex), yChild: rowY(index), endX: END_X })
            );
            continue;
        }
        litPaths.push(
            buildSplitCurvePath({ x: splitX, yParent: rowY(parentIndex), yChild: rowY(index), endX: litEnd })
        );
        if (litEnd < END_X) {
            dimPaths.push(`M${litEnd} ${rowY(index)}H${END_X}`);
        }
    }

    const dimDots: LineageDot[] = [];
    const litDots: LineageDot[] = [];
    appendDots({ branches, parentIndices, splitXByRow, litEndByRow, activeIndex, dimDots, litDots });

    return {
        width: GRAPH_WIDTH,
        height: branches.length * ROW_HEIGHT,
        dimPaths,
        litPaths,
        dimDots,
        litDots,
    };
}

function formatShortDate(timestamp: number): string | null {
    if (!Number.isFinite(timestamp) || timestamp <= 0) {
        return null;
    }
    const date = new Date(timestamp);
    const day = date.getDate();
    const month = SHORT_MONTHS[date.getMonth()];
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    return `${day} ${month}, ${hours}:${minutes}`;
}

export function formatBranchSubtitle(branch: BranchRecord, branches: readonly BranchRecord[]): string {
    const dateText = formatShortDate(branch.createdAt);
    if (branch.sourceBranchId === null) {
        if (dateText) {
            return `Created ${dateText}`;
        }
        return 'Created';
    }

    const parent = branches.find((candidate) => candidate.branchId === branch.sourceBranchId);
    const origin = parent ? `Split from ${parent.name}` : 'Split';
    if (dateText) {
        return `${origin}, ${dateText}`;
    }
    return origin;
}

export function formatMergeBranchNotice(
    sourceName: string,
    targetName: string,
    summary: MergeBranchOutcome
): MergeBranchNotice {
    if (summary.documentsMerged === 0 && summary.documentsNew === 0) {
        return {
            level: 'info',
            message: 'No changes detected. The projects are already in sync.',
        };
    }

    const parts: string[] = [];
    if (summary.tracksAdded > 0) {
        const trackWord = summary.tracksAdded === 1 ? 'track' : 'tracks';
        parts.push(`${summary.tracksAdded} new ${trackWord} added`);
    }
    if (summary.documentsMerged > 0) {
        const docWord = summary.documentsMerged === 1 ? 'document' : 'documents';
        parts.push(`${summary.documentsMerged} ${docWord} merged`);
    }
    if (summary.documentsNew > 0) {
        const newDocWord = summary.documentsNew === 1 ? 'document' : 'documents';
        parts.push(`${summary.documentsNew} new ${newDocWord} imported`);
    }

    return {
        level: 'success',
        message: `Merged “${sourceName}” into ${targetName}: ${parts.join(', ')}.`,
    };
}
