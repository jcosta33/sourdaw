import { beforeEach, describe, expect, it, vi } from 'vitest';

import { NAMED_PROJECT_KEY_PREFIX } from '../../../models/ProjectData';
import { listRawNamedProjectRecords } from '../listRawNamedProjectRecords';
import { storageSupport } from '../storageSupport';

vi.mock('../storageSupport', () => ({
    storageSupport: {
        listIndexedDbRecords: vi.fn(),
    },
}));

describe('listRawNamedProjectRecords', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('returns only named project records and preserves non-string values without throwing', async () => {
        const objectValue = { broken: true };
        vi.mocked(storageSupport.listIndexedDbRecords).mockResolvedValue([
            { key: 'sourdaw:active-project', value: '{}' },
            { key: `backup:${NAMED_PROJECT_KEY_PREFIX}1`, value: '{}' },
            { key: 42, value: '{}' },
            { key: `${NAMED_PROJECT_KEY_PREFIX}100`, value: '{"ok":true}' },
            { key: `${NAMED_PROJECT_KEY_PREFIX}200`, value: objectValue },
            { key: `${NAMED_PROJECT_KEY_PREFIX}300`, value: null },
        ]);

        const records = await listRawNamedProjectRecords();

        expect(records).toEqual([
            { key: `${NAMED_PROJECT_KEY_PREFIX}100`, value: '{"ok":true}' },
            { key: `${NAMED_PROJECT_KEY_PREFIX}200`, value: objectValue },
            { key: `${NAMED_PROJECT_KEY_PREFIX}300`, value: null },
        ]);
    });

    it('propagates IndexedDB read failures instead of returning an empty list', async () => {
        const failure = new Error('Project storage is unavailable');
        vi.mocked(storageSupport.listIndexedDbRecords).mockRejectedValue(failure);

        await expect(listRawNamedProjectRecords()).rejects.toBe(failure);
    });
});
