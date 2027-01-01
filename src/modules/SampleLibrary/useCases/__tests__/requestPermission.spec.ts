import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../repositories/libraryPersistence/requestPermission', () => ({
    requestPermission: vi.fn().mockResolvedValue(true),
}));

import { requestPermission as repoRequestPermission } from '../../repositories/libraryPersistence/requestPermission';
import { setSampleWaveforms, waveformStore } from '../../stores/waveformStore';
import { requestPermission } from '../requestPermission';

function seedWaveforms(): void {
    waveformStore.set({ bySampleId: new Map() });
    setSampleWaveforms([
        ['failed', { libraryRootId: 'root-1', version: 'v', status: 'none' }],
        ['drawn', { libraryRootId: 'root-1', version: 'v', status: 'drawn', peaks: [1] }],
        ['elsewhere', { libraryRootId: 'root-2', version: 'v', status: 'none' }],
    ]);
}

function seededIds(): string[] {
    return Array.from(waveformStore.value?.bySampleId.keys() ?? []);
}

describe('requestPermission', () => {
    beforeEach(() => {
        vi.mocked(repoRequestPermission).mockClear();
        seedWaveforms();
    });

    it('delegates to the repository implementation', async () => {
        const result = await requestPermission('root-1');
        expect(result).toBe(true);
        expect(repoRequestPermission).toHaveBeenCalledWith('root-1');
    });

    it("forgets the root's failed waveforms once access is granted, so they are tried again", async () => {
        await requestPermission('root-1');

        expect(seededIds()).toEqual(['drawn', 'elsewhere']);
    });

    it('keeps them when access is refused', async () => {
        vi.mocked(repoRequestPermission).mockResolvedValueOnce(false);

        await requestPermission('root-1');

        expect(seededIds()).toEqual(['failed', 'drawn', 'elsewhere']);
    });
});
