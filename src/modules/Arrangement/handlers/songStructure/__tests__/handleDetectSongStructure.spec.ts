import { describe, it, expect, vi, beforeEach } from 'vitest';

import { notifyUser } from '#/utils/Notification/notifyUser';

import { detectAndApplySongStructure } from '../../../useCases/detectAndApplySongStructure';
import { handleDetectSongStructure } from '../handleDetectSongStructure';

vi.mock('../../../useCases/detectAndApplySongStructure', () => ({
    detectAndApplySongStructure: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

describe('handleDetectSongStructure', () => {
    beforeEach(() => {
        vi.mocked(detectAndApplySongStructure).mockReset();
        vi.mocked(notifyUser).mockReset();
    });

    it('notifies warning when detection returns no sections', async () => {
        vi.mocked(detectAndApplySongStructure).mockReturnValue([]);

        await handleDetectSongStructure.execute({
            type: 'detectSongStructure',
            payload: { trackId: 't1' },
        });

        expect(notifyUser).toHaveBeenCalledWith('No clips found to analyze — add some clips first', 'warning');
    });

    it('is not undoable — it captures no pre-state and supplies no inverseAction', () => {
        expect(handleDetectSongStructure.undoable).toBe(false);
        expect(handleDetectSongStructure.canReportConflict).not.toBe(true);
    });

    it('notifies success with section names when detection finds sections', async () => {
        vi.mocked(detectAndApplySongStructure).mockReturnValue([
            // @ts-expect-error — partial Section for test
            { name: 'Intro' },
            // @ts-expect-error — partial Section for test
            { name: 'Verse' },
        ]);

        await handleDetectSongStructure.execute({
            type: 'detectSongStructure',
            payload: { trackId: 't1' },
        });

        expect(notifyUser).toHaveBeenCalledWith('Detected 2 sections: Intro, Verse', 'success');
    });
});
