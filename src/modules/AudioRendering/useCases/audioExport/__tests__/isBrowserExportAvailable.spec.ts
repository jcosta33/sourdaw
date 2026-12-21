import { beforeEach, describe, expect, it, vi } from 'vitest';

import { hasBrowserSaveFilePicker } from '../../../repositories/audioExport/browserSaveFilePicker';
import { isBrowserExportAvailable } from '../isBrowserExportAvailable';

vi.mock('../../../repositories/audioExport/browserSaveFilePicker', () => ({
    hasBrowserSaveFilePicker: vi.fn(),
}));

describe('isBrowserExportAvailable', () => {
    beforeEach(() => {
        vi.mocked(hasBrowserSaveFilePicker).mockReset();
    });

    it('reports the browser Save File picker capability', () => {
        vi.mocked(hasBrowserSaveFilePicker).mockReturnValue(true);

        expect(isBrowserExportAvailable()).toBe(true);
    });

    it('reports a browser without the Save File picker as unavailable', () => {
        vi.mocked(hasBrowserSaveFilePicker).mockReturnValue(false);

        expect(isBrowserExportAvailable()).toBe(false);
    });
});
