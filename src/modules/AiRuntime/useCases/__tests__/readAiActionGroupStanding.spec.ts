import { describe, expect, it } from 'vitest';

import { readAiActionGroupStanding } from '../readAiActionGroupStanding';

describe('readAiActionGroupStanding', () => {
    it("returns 'runtime' for runtime execution groups regardless of undo history", () => {
        const standing = readAiActionGroupStanding(
            { groupId: 'runtime-1', executionKind: 'runtime' },
            {
                past: [{ groupId: 'runtime-1' }],
                future: [{ groupId: 'runtime-1' }],
            },
            'runtime-1'
        );

        expect(standing).toBe('runtime');
    });

    it("returns 'applied' when the group is the latest entry in past", () => {
        const standing = readAiActionGroupStanding(
            { groupId: 'group-1', executionKind: 'project' },
            {
                past: [{ groupId: 'group-1' }],
                future: [],
            }
        );

        expect(standing).toBe('applied');
    });

    it("returns 'applied' when newer entries sit on top of the group in past", () => {
        const standing = readAiActionGroupStanding(
            { groupId: 'group-1', executionKind: 'project' },
            {
                past: [{ groupId: 'group-1' }, { groupId: 'group-2' }, { groupId: undefined }],
                future: [],
            }
        );

        expect(standing).toBe('applied');
    });

    it("returns 'undone' when the group is only present in future", () => {
        const standing = readAiActionGroupStanding(
            { groupId: 'group-1', executionKind: 'project' },
            {
                past: [{ groupId: 'group-0' }],
                future: [{ groupId: 'group-1' }],
            }
        );

        expect(standing).toBe('undone');
    });

    it("returns 'unavailable' when past and future are empty", () => {
        const standing = readAiActionGroupStanding(
            { groupId: 'group-1', executionKind: 'project' },
            { past: [], future: [] }
        );

        expect(standing).toBe('unavailable');
    });

    it("returns 'unavailable' when the group is absent from non-empty history", () => {
        const standing = readAiActionGroupStanding(
            { groupId: 'group-1', executionKind: 'project' },
            {
                past: [{ groupId: 'other-1' }],
                future: [{ groupId: 'other-2' }],
            }
        );

        expect(standing).toBe('unavailable');
    });

    it("returns 'unavailable' when the group's entries are split across both past and future", () => {
        const standing = readAiActionGroupStanding(
            { groupId: 'group-1', executionKind: 'project' },
            {
                past: [{ groupId: 'group-1' }],
                future: [{ groupId: 'group-1' }],
            }
        );

        expect(standing).toBe('unavailable');
    });

    it("returns 'applied' when the group matches activeComparisonGroupId even if entries are in future", () => {
        const standing = readAiActionGroupStanding(
            { groupId: 'group-1', executionKind: 'project' },
            {
                past: [],
                future: [{ groupId: 'group-1' }],
            },
            'group-1'
        );

        expect(standing).toBe('applied');
    });

    it("returns 'applied' when the group matches activeComparisonGroupId even if entries are absent", () => {
        const standing = readAiActionGroupStanding(
            { groupId: 'group-1', executionKind: 'project' },
            { past: [], future: [] },
            'group-1'
        );

        expect(standing).toBe('applied');
    });

    it('does not treat a different activeComparisonGroupId as keeping this group applied', () => {
        const standing = readAiActionGroupStanding(
            { groupId: 'group-1', executionKind: 'project' },
            {
                past: [],
                future: [{ groupId: 'group-1' }],
            },
            'group-2'
        );

        expect(standing).toBe('undone');
    });
});
