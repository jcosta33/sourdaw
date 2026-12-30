import { describe, expect, it } from 'vitest';

import { getOutermostCollapsedFolderIds } from '../getOutermostCollapsedFolderIds';

describe('getOutermostCollapsedFolderIds', () => {
    it('gives each track the closed folder nearest the root, through an open one', () => {
        const folderIds = getOutermostCollapsedFolderIds([
            { id: 'outer', kind: 'folder', parentId: null, collapsed: true },
            { id: 'open', kind: 'folder', parentId: 'outer', collapsed: false },
            { id: 'inner', kind: 'folder', parentId: 'open', collapsed: true },
            { id: 'kick', kind: 'audio', parentId: 'inner', collapsed: false },
            { id: 'loose', kind: 'audio', parentId: null, collapsed: false },
        ]);

        expect(Object.fromEntries(folderIds)).toEqual({ open: 'outer', inner: 'outer', kick: 'outer' });
    });

    it('stops at a parent that no longer exists, keeping the closed folder below it', () => {
        const folderIds = getOutermostCollapsedFolderIds([
            { id: 'closed', kind: 'folder', parentId: 'gone', collapsed: true },
            { id: 'kick', kind: 'audio', parentId: 'closed', collapsed: false },
        ]);

        expect(Object.fromEntries(folderIds)).toEqual({ kick: 'closed' });
    });

    it('stops at a parent loop', () => {
        const folderIds = getOutermostCollapsedFolderIds([
            { id: 'first', kind: 'folder', parentId: 'second', collapsed: true },
            { id: 'second', kind: 'folder', parentId: 'first', collapsed: true },
        ]);

        expect(Object.fromEntries(folderIds)).toEqual({ first: 'second', second: 'first' });
    });
});
