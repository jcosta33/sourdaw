export type BranchLineageNode = {
    branchId: string;
    name: string;
    sourceBranchId: string | null;
    createdAt: number;
};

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

function resolveParentIndices(branches: readonly BranchLineageNode[]): number[] {
    const indexById = new Map<string, number>();
    for (const [index, branch] of branches.entries()) {
        indexById.set(branch.branchId, index);
    }

    const parentIndices: number[] = [];
    for (const [index, branch] of branches.entries()) {
        if (index === 0) {
            parentIndices.push(-1);
            continue;
        }
        let resolved: number | undefined;
        if (branch.sourceBranchId !== null) {
            resolved = indexById.get(branch.sourceBranchId);
        }
        if (resolved === undefined || resolved === index) {
            parentIndices.push(0);
        } else {
            parentIndices.push(resolved);
        }
    }
    return parentIndices;
}

type CandidateBranch = {
    index: number;
    createdAt: number;
};

function isEarlierCandidate(candidate: CandidateBranch, current: CandidateBranch | null): boolean {
    if (current === null) {
        return true;
    }
    if (candidate.createdAt !== current.createdAt) {
        return candidate.createdAt < current.createdAt;
    }
    return candidate.index < current.index;
}

function pickNextUnplacedBranch(
    branches: readonly BranchLineageNode[],
    parentIndices: readonly number[],
    placed: ReadonlySet<number>
): number {
    let bestReady: CandidateBranch | null = null;
    let bestFallback: CandidateBranch | null = null;

    for (const [index, branch] of branches.entries()) {
        if (index === 0 || placed.has(index)) {
            continue;
        }
        const candidate: CandidateBranch = { index, createdAt: branch.createdAt };
        if (isEarlierCandidate(candidate, bestFallback)) {
            bestFallback = candidate;
        }
        const parentIndex = parentIndices[index] ?? 0;
        if (placed.has(parentIndex) && isEarlierCandidate(candidate, bestReady)) {
            bestReady = candidate;
        }
    }

    if (bestReady !== null) {
        return bestReady.index;
    }
    if (bestFallback !== null) {
        return bestFallback.index;
    }
    return -1;
}

function computeSplitXByRow(branches: readonly BranchLineageNode[], parentIndices: readonly number[]): number[] {
    const splitXByRow = Array.from({ length: branches.length }, () => START_X);
    const positions = resolveSplitPositions(branches.length - 1);
    const placed = new Set<number>([0]);

    for (const splitX of positions) {
        const nextIndex = pickNextUnplacedBranch(branches, parentIndices, placed);
        if (nextIndex === -1) {
            break;
        }
        placed.add(nextIndex);
        splitXByRow[nextIndex] = splitX;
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
        current = parentIndices[current] ?? -1;
    }

    if (reversed.at(-1) !== 0) {
        reversed.push(0);
    }

    return reversed.reverse();
}

function buildLitEndByRow(activeChain: readonly number[], splitXByRow: readonly number[]): Map<number, number> {
    const litEndByRow = new Map<number, number>();
    for (const [pos, row] of activeChain.entries()) {
        const nextRow = activeChain[pos + 1];
        let litEnd = END_X;
        if (nextRow !== undefined) {
            litEnd = splitXByRow[nextRow] ?? END_X;
        }
        litEndByRow.set(row, litEnd);
    }
    return litEndByRow;
}

function appendDots(input: {
    branches: readonly BranchLineageNode[];
    parentIndices: readonly number[];
    splitXByRow: readonly number[];
    litEndByRow: ReadonlyMap<number, number>;
    activeIndex: number;
    dimDots: LineageDot[];
    litDots: LineageDot[];
}): void {
    const { branches, parentIndices, splitXByRow, litEndByRow, activeIndex, dimDots, litDots } = input;
    litDots.push({ cx: START_X, cy: rowY(0) });

    for (const [index] of branches.entries()) {
        if (index === 0) {
            continue;
        }
        const parentIndex = parentIndices[index] ?? 0;
        const splitX = splitXByRow[index] ?? START_X;
        const parentLitEnd = litEndByRow.get(parentIndex);
        const dot: LineageDot = { cx: splitX, cy: rowY(parentIndex) };
        if (parentLitEnd !== undefined && splitX <= parentLitEnd) {
            litDots.push(dot);
        } else {
            dimDots.push(dot);
        }
    }

    for (const [index] of branches.entries()) {
        const endDot: LineageDot = { cx: END_X, cy: rowY(index) };
        if (index === activeIndex) {
            litDots.push(endDot);
        } else {
            dimDots.push(endDot);
        }
    }
}

export function buildBranchLineageGraph(
    branches: readonly BranchLineageNode[],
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
    const litEndByRow = buildLitEndByRow(activeChain, splitXByRow);

    const dimPaths: string[] = [];
    const litPaths: string[] = [];
    const rootLitEnd = litEndByRow.get(0) ?? END_X;
    litPaths.push(`M${START_X} ${rowY(0)}H${rootLitEnd}`);
    if (rootLitEnd < END_X) {
        dimPaths.push(`M${rootLitEnd} ${rowY(0)}H${END_X}`);
    }

    for (const [index] of branches.entries()) {
        if (index === 0) {
            continue;
        }
        const parentIndex = parentIndices[index] ?? 0;
        const splitX = splitXByRow[index] ?? START_X;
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
    const month = SHORT_MONTHS[date.getMonth()];
    if (!month) {
        return null;
    }
    const day = date.getDate();
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    return `${day} ${month}, ${hours}:${minutes}`;
}

export function formatBranchSubtitle(branch: BranchLineageNode, branches: readonly BranchLineageNode[]): string {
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
