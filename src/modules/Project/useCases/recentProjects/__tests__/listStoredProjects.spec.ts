import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CURRENT_PROJECT_VERSION, NAMED_PROJECT_KEY_PREFIX } from '../../../models/ProjectData';
import { listRawNamedProjectRecords } from '../../../repositories/project/listRawNamedProjectRecords';
import { listStoredProjects } from '../listStoredProjects';

vi.mock('../../../repositories/project/listRawNamedProjectRecords', () => ({
    listRawNamedProjectRecords: vi.fn(),
}));

const makeProjectJson = ({
    version = CURRENT_PROJECT_VERSION,
    name,
    createdAt,
    updatedAt,
    projectId,
}: {
    version?: number;
    name: string;
    createdAt: number;
    updatedAt: number;
    projectId?: string;
}): string => {
    const meta: Record<string, unknown> = {
        name,
        createdAt,
        updatedAt,
        keyRoot: 0,
        scaleName: 'chromatic',
        tuning: { name: 'Equal Temperament', frequencies: [] },
    };
    if (projectId !== undefined) {
        meta.projectId = projectId;
    }
    return JSON.stringify({
        version,
        meta,
        arrangement: { tracks: [] },
    });
};

describe('listStoredProjects', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('returns all 12 stored projects sorted newest first without capping at 10', async () => {
        const records = Array.from({ length: 12 }, (_, index) => {
            const stamp = 1_700_000_000_000 + index * 1_000;
            return {
                key: `${NAMED_PROJECT_KEY_PREFIX}${stamp}`,
                value: makeProjectJson({
                    name: `Song ${index + 1}`,
                    createdAt: stamp,
                    updatedAt: stamp,
                    projectId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
                }),
            };
        });
        vi.mocked(listRawNamedProjectRecords).mockResolvedValue(records);

        const result = await listStoredProjects();

        expect(result).toHaveLength(12);
        expect(result.every((entry) => entry.status === 'readable')).toBe(true);
        const names = result.map((entry) => (entry.status === 'readable' ? entry.name : entry.label));
        expect(names[0]).toBe('Song 12');
        expect(names[10]).toBe('Song 2');
        expect(names[11]).toBe('Song 1');
    });

    it('defaults blank names to Untitled Project and omits missing projectId on legacy v1 records', async () => {
        vi.mocked(listRawNamedProjectRecords).mockResolvedValue([
            {
                key: `${NAMED_PROJECT_KEY_PREFIX}1000`,
                value: makeProjectJson({ version: 1, name: '   ', createdAt: 1000, updatedAt: 2000 }),
            },
        ]);

        const result = await listStoredProjects();

        expect(result).toEqual([
            {
                status: 'readable',
                key: `${NAMED_PROJECT_KEY_PREFIX}1000`,
                name: 'Untitled Project',
                createdAt: 1000,
                updatedAt: 2000,
            },
        ]);
    });

    it('marks non-string, invalid JSON, and unhydratable records unreadable without hiding readable projects', async () => {
        const healthyProjectId = '11111111-1111-4111-8111-111111111111';
        vi.mocked(listRawNamedProjectRecords).mockResolvedValue([
            {
                key: `${NAMED_PROJECT_KEY_PREFIX}500`,
                value: { corrupted: true },
            },
            {
                key: `${NAMED_PROJECT_KEY_PREFIX}900`,
                value: '{not-valid-json',
            },
            {
                key: `${NAMED_PROJECT_KEY_PREFIX}custom-bad`,
                value: JSON.stringify({ version: 0, meta: { name: 'Corrupt' } }),
            },
            {
                key: NAMED_PROJECT_KEY_PREFIX,
                value: 123,
            },
            {
                key: `${NAMED_PROJECT_KEY_PREFIX}1000`,
                value: makeProjectJson({
                    name: 'Healthy Project',
                    createdAt: 1000,
                    updatedAt: 1500,
                    projectId: healthyProjectId,
                }),
            },
        ]);

        const result = await listStoredProjects();

        expect(result).toEqual([
            {
                status: 'readable',
                key: `${NAMED_PROJECT_KEY_PREFIX}1000`,
                name: 'Healthy Project',
                createdAt: 1000,
                updatedAt: 1500,
                projectId: healthyProjectId,
            },
            { status: 'unreadable', key: `${NAMED_PROJECT_KEY_PREFIX}900`, label: '900' },
            { status: 'unreadable', key: `${NAMED_PROJECT_KEY_PREFIX}500`, label: '500' },
            { status: 'unreadable', key: `${NAMED_PROJECT_KEY_PREFIX}custom-bad`, label: 'custom-bad' },
            { status: 'unreadable', key: NAMED_PROJECT_KEY_PREFIX, label: NAMED_PROJECT_KEY_PREFIX },
        ]);
    });

    it('propagates repository errors so the UI can show retry state', async () => {
        const failure = new Error('IDB unavailable');
        vi.mocked(listRawNamedProjectRecords).mockRejectedValue(failure);

        await expect(listStoredProjects()).rejects.toBe(failure);
    });

    it('sorts readable entries by updatedAt desc, createdAt desc, then key desc', async () => {
        vi.mocked(listRawNamedProjectRecords).mockResolvedValue([
            {
                key: `${NAMED_PROJECT_KEY_PREFIX}100`,
                value: makeProjectJson({
                    name: 'Oldest Created Newest Updated',
                    createdAt: 100,
                    updatedAt: 5000,
                    projectId: '00000000-0000-4000-8000-000000000001',
                }),
            },
            {
                key: `${NAMED_PROJECT_KEY_PREFIX}200`,
                value: makeProjectJson({
                    name: 'Tie Older Created',
                    createdAt: 200,
                    updatedAt: 3000,
                    projectId: '00000000-0000-4000-8000-000000000002',
                }),
            },
            {
                key: `${NAMED_PROJECT_KEY_PREFIX}300a`,
                value: makeProjectJson({
                    name: 'Tie Key A',
                    createdAt: 300,
                    updatedAt: 3000,
                    projectId: '00000000-0000-4000-8000-000000000003',
                }),
            },
            {
                key: `${NAMED_PROJECT_KEY_PREFIX}300b`,
                value: makeProjectJson({
                    name: 'Tie Key B',
                    createdAt: 300,
                    updatedAt: 3000,
                    projectId: '00000000-0000-4000-8000-000000000004',
                }),
            },
        ]);

        const result = await listStoredProjects();
        const names = result.map((entry) => (entry.status === 'readable' ? entry.name : entry.label));

        expect(names).toEqual(['Oldest Created Newest Updated', 'Tie Key B', 'Tie Key A', 'Tie Older Created']);
    });

    it('sorts numeric unreadable suffixes numerically and treats whitespace-only suffixes as non-numeric', async () => {
        vi.mocked(listRawNamedProjectRecords).mockResolvedValue([
            { key: `${NAMED_PROJECT_KEY_PREFIX}900`, value: 'bad' },
            { key: `${NAMED_PROJECT_KEY_PREFIX}1000`, value: 'bad' },
            { key: `${NAMED_PROJECT_KEY_PREFIX}   `, value: 'bad' },
            { key: `${NAMED_PROJECT_KEY_PREFIX}aaa`, value: 'bad' },
        ]);

        const result = await listStoredProjects();

        expect(result.map((entry) => entry.key)).toEqual([
            `${NAMED_PROJECT_KEY_PREFIX}1000`,
            `${NAMED_PROJECT_KEY_PREFIX}900`,
            `${NAMED_PROJECT_KEY_PREFIX}aaa`,
            `${NAMED_PROJECT_KEY_PREFIX}   `,
        ]);
    });

    it('normalizes flat v1 records, rejects JSON primitives, and omits non-canonical v1 projectId', async () => {
        vi.mocked(listRawNamedProjectRecords).mockResolvedValue([
            {
                key: `${NAMED_PROJECT_KEY_PREFIX}100`,
                value: JSON.stringify({
                    version: 1,
                    name: 'Flat Legacy Song',
                    createdAt: 100,
                    updatedAt: 200,
                    tracks: { tracks: [], selectedTrackId: null },
                }),
            },
            {
                key: `${NAMED_PROJECT_KEY_PREFIX}200`,
                value: makeProjectJson({
                    version: 1,
                    name: 'Non-canonical Id Song',
                    createdAt: 200,
                    updatedAt: 300,
                    projectId: 'not-a-uuid',
                }),
            },
            { key: `${NAMED_PROJECT_KEY_PREFIX}null`, value: 'null' },
            { key: `${NAMED_PROJECT_KEY_PREFIX}array`, value: '[]' },
        ]);

        const result = await listStoredProjects();

        expect(result).toEqual([
            {
                status: 'readable',
                key: `${NAMED_PROJECT_KEY_PREFIX}200`,
                name: 'Non-canonical Id Song',
                createdAt: 200,
                updatedAt: 300,
            },
            {
                status: 'readable',
                key: `${NAMED_PROJECT_KEY_PREFIX}100`,
                name: 'Flat Legacy Song',
                createdAt: 100,
                updatedAt: 200,
            },
            { status: 'unreadable', key: `${NAMED_PROJECT_KEY_PREFIX}null`, label: 'null' },
            { status: 'unreadable', key: `${NAMED_PROJECT_KEY_PREFIX}array`, label: 'array' },
        ]);
    });

    it('classifies higher-version records as newer-version between readable and unreadable entries', async () => {
        vi.mocked(listRawNamedProjectRecords).mockResolvedValue([
            {
                key: `${NAMED_PROJECT_KEY_PREFIX}100`,
                value: '{not-valid-json',
            },
            {
                key: `${NAMED_PROJECT_KEY_PREFIX}200`,
                value: JSON.stringify({ version: CURRENT_PROJECT_VERSION + 1, meta: { name: 'Future Song' } }),
            },
            {
                key: `${NAMED_PROJECT_KEY_PREFIX}300`,
                value: JSON.stringify({ version: CURRENT_PROJECT_VERSION + 2 }),
            },
            {
                key: `${NAMED_PROJECT_KEY_PREFIX}400`,
                value: makeProjectJson({
                    name: 'Readable Song',
                    createdAt: 400,
                    updatedAt: 400,
                    projectId: '22222222-2222-4222-8222-222222222222',
                }),
            },
        ]);

        const result = await listStoredProjects();

        expect(result).toEqual([
            {
                status: 'readable',
                key: `${NAMED_PROJECT_KEY_PREFIX}400`,
                name: 'Readable Song',
                createdAt: 400,
                updatedAt: 400,
                projectId: '22222222-2222-4222-8222-222222222222',
            },
            { status: 'newer-version', key: `${NAMED_PROJECT_KEY_PREFIX}300`, label: '300' },
            { status: 'newer-version', key: `${NAMED_PROJECT_KEY_PREFIX}200`, label: 'Future Song' },
            { status: 'unreadable', key: `${NAMED_PROJECT_KEY_PREFIX}100`, label: '100' },
        ]);
    });
});
