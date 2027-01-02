import { beforeEach, describe, expect, it, vi } from 'vitest';

import { readFileBytes } from '#/utils/desktopBridge';

import { readExternalFile } from '../readExternalFile';

vi.mock('#/utils/desktopBridge', () => ({
    readFileBytes: vi.fn(),
}));

describe('readExternalFile', () => {
    beforeEach(() => {
        vi.mocked(readFileBytes).mockReset();
    });

    it('reads file bytes through the desktop bridge and wraps them in a File named by path basename', async () => {
        vi.mocked(readFileBytes).mockResolvedValueOnce(new Uint8Array([10, 20, 30]));

        const file = await readExternalFile('/Users/jose/Audio/kick.wav');

        expect(readFileBytes).toHaveBeenCalledWith({ path: '/Users/jose/Audio/kick.wav' });
        expect(file).toBeInstanceOf(File);
        expect(file.name).toBe('kick.wav');
        expect(file.size).toBe(3);
        expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([10, 20, 30]));
    });
});
