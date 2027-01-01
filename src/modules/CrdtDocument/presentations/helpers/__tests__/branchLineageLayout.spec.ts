import { describe, expect, it } from 'vitest';

import { type BranchRecord } from '../../../stores/branchStore';
import {
    buildBranchLineageGraph,
    formatBranchSubtitle,
    formatMergeBranchNotice,
} from '../branchLineageLayout';

function makeBranch(overrides: Partial<BranchRecord> & { branchId: string; name: string }): BranchRecord {
    return {
        rootDocId: `branch_${overrides.branchId}`,
        sourceBranchId: 'main',
        createdAt: 1,
        createdFromHeads: [],
        note: '',
        ...overrides,
    };
}

describe('branchLineageLayout', () => {
    describe('buildBranchLineageGraph', () => {
        it('returns an empty graph for zero branches', () => {
            expect(buildBranchLineageGraph([], 'main')).toEqual({
                width: 176,
                height: 0,
                dimPaths: [],
                litPaths: [],
                dimDots: [],
                litDots: [],
            });
        });

        it('matches the Utility.html 4-branch geometry when Harder drop is active', () => {
            const branches: BranchRecord[] = [
                makeBranch({
                    branchId: 'main',
                    name: 'Main',
                    rootDocId: 'root',
                    sourceBranchId: null,
                    createdAt: new Date(2026, 11, 2, 19, 12).getTime(),
                }),
                makeBranch({
                    branchId: 'radio',
                    name: 'Radio edit',
                    sourceBranchId: 'main',
                    createdAt: new Date(2026, 11, 20, 10, 15).getTime(),
                }),
                makeBranch({
                    branchId: 'drop',
                    name: 'Harder drop',
                    sourceBranchId: 'main',
                    createdAt: new Date(2026, 11, 18, 21, 40).getTime(),
                }),
                makeBranch({
                    branchId: 'vocals',
                    name: 'No vocals',
                    sourceBranchId: 'drop',
                    createdAt: new Date(2026, 11, 22, 23, 5).getTime(),
                }),
            ];

            const graph = buildBranchLineageGraph(branches, 'drop');

            expect(graph.width).toBe(176);
            expect(graph.height).toBe(224);
            expect(graph.litPaths).toEqual([
                'M12 28H46',
                'M46 28V130Q46 140 56 140H146',
            ]);
            expect(graph.dimPaths).toEqual([
                'M46 28H146',
                'M84 28V74Q84 84 94 84H146',
                'M112 140V186Q112 196 122 196H146',
            ]);
            expect(graph.litDots).toEqual([
                { cx: 12, cy: 28 },
                { cx: 46, cy: 28 },
                { cx: 112, cy: 140 },
                { cx: 146, cy: 140 },
            ]);
            expect(graph.dimDots).toEqual([
                { cx: 84, cy: 28 },
                { cx: 146, cy: 28 },
                { cx: 146, cy: 84 },
                { cx: 146, cy: 196 },
            ]);
        });

        it('orders parent splitX before child even with older child createdAt and upward splits', () => {
            const branches: BranchRecord[] = [
                makeBranch({ branchId: 'main', name: 'Main', rootDocId: 'root', sourceBranchId: null, createdAt: 100 }),
                makeBranch({ branchId: 'child', name: 'Child', sourceBranchId: 'parent', createdAt: 50 }),
                makeBranch({ branchId: 'parent', name: 'Parent', sourceBranchId: 'main', createdAt: 200 }),
            ];

            const graph = buildBranchLineageGraph(branches, 'child');

            // Parent splits at 46, child splits from parent (row 2) upward to row 1 at 88.
            expect(graph.litPaths).toEqual([
                'M12 28H46',
                'M88 140V94Q88 84 98 84H146',
                'M46 28V130Q46 140 56 140H88',
            ]);
            expect(graph.dimPaths).toEqual(['M46 28H146', 'M88 140H146']);
        });

        it('falls back to Main when sourceBranchId is missing', () => {
            const branches: BranchRecord[] = [
                makeBranch({ branchId: 'main', name: 'Main', rootDocId: 'root', sourceBranchId: null, createdAt: 1 }),
                makeBranch({ branchId: 'orphan', name: 'Orphan', sourceBranchId: 'deleted-parent', createdAt: 2 }),
            ];

            const graph = buildBranchLineageGraph(branches, 'main');

            expect(graph.litPaths).toEqual(['M12 28H146']);
            expect(graph.dimPaths).toEqual(['M64 28V74Q64 84 74 84H146']);
            expect(graph.litDots).toEqual([
                { cx: 12, cy: 28 },
                { cx: 64, cy: 28 },
                { cx: 146, cy: 28 },
            ]);
        });
    });

    describe('formatBranchSubtitle', () => {
        const branches: BranchRecord[] = [
            makeBranch({
                branchId: 'main',
                name: 'Main',
                rootDocId: 'root',
                sourceBranchId: null,
                createdAt: new Date(2026, 11, 2, 19, 12).getTime(),
            }),
            makeBranch({
                branchId: 'drop',
                name: 'Harder drop',
                sourceBranchId: 'main',
                createdAt: new Date(2026, 11, 18, 21, 40).getTime(),
            }),
            makeBranch({
                branchId: 'orphan',
                name: 'Orphan',
                sourceBranchId: 'deleted',
                createdAt: new Date(2026, 0, 5, 8, 5).getTime(),
            }),
            makeBranch({
                branchId: 'nodate',
                name: 'No date',
                sourceBranchId: 'main',
                createdAt: 0,
            }),
        ];

        it('formats root and forked subtitles deterministically', () => {
            expect(formatBranchSubtitle(branches[0], branches)).toBe('Created 2 Dec, 19:12');
            expect(formatBranchSubtitle(branches[1], branches)).toBe('Split from Main, 18 Dec, 21:40');
            expect(formatBranchSubtitle(branches[2], branches)).toBe('Split, 5 Jan, 08:05');
            expect(formatBranchSubtitle(branches[3], branches)).toBe('Split from Main');
        });
    });

    describe('formatMergeBranchNotice', () => {
        it('returns info notice when already in sync', () => {
            expect(
                formatMergeBranchNotice('Radio edit', 'Main', {
                    tracksAdded: 0,
                    documentsMerged: 0,
                    documentsNew: 0,
                })
            ).toEqual({
                level: 'info',
                message: 'No changes detected. The projects are already in sync.',
            });
        });

        it('returns success notice summarizing tracks and documents', () => {
            expect(
                formatMergeBranchNotice('Radio edit', 'Harder drop', {
                    tracksAdded: 2,
                    documentsMerged: 1,
                    documentsNew: 0,
                })
            ).toEqual({
                level: 'success',
                message: 'Merged “Radio edit” into Harder drop: 2 new tracks added, 1 document merged.',
            });
        });
    });
});
