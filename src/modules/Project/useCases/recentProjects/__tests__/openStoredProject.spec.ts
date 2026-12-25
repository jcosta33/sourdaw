import { beforeEach, describe, expect, it, vi } from 'vitest';

import { pendingProjectReplacements } from '../../projectPersistence/pendingProjectReplacements';
import { saveProjectBeforeReplacement } from '../../projectPersistence/saveProject/saveProjectBeforeReplacement';
import { isOpenProjectKey } from '../isOpenProjectKey';
import { loadRecentProject } from '../loadRecentProject';
import { openStoredProject } from '../openStoredProject';

vi.mock('../isOpenProjectKey', () => ({
    isOpenProjectKey: vi.fn(),
}));

vi.mock('../../projectPersistence/saveProject/saveProjectBeforeReplacement', () => ({
    saveProjectBeforeReplacement: vi.fn(),
}));

vi.mock('../loadRecentProject', () => ({
    loadRecentProject: vi.fn(),
}));

describe('openStoredProject', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(isOpenProjectKey).mockReturnValue(false);
        vi.mocked(saveProjectBeforeReplacement).mockResolvedValue('save-closed-takes');
        vi.mocked(loadRecentProject).mockResolvedValue('committed');
    });

    it('withdraws pending replacements and returns already-open for the open project (#5536)', async () => {
        vi.mocked(isOpenProjectKey).mockReturnValue(true);
        const isStillChosen = pendingProjectReplacements.capture();

        const outcome = await openStoredProject({ key: 'sourdaw:project:1', projectId: 'pid-open' });

        expect(outcome).toBe('already-open');
        expect(isOpenProjectKey).toHaveBeenCalledWith('sourdaw:project:1', 'pid-open');
        expect(isStillChosen()).toBe(false);
        expect(saveProjectBeforeReplacement).not.toHaveBeenCalled();
        expect(loadRecentProject).not.toHaveBeenCalled();
    });

    it('passes targetRecentProjectId and shouldContinue, and commits when opening a colliding distinct project (#8460)', async () => {
        vi.mocked(saveProjectBeforeReplacement).mockResolvedValue('discard');

        const outcome = await openStoredProject({ key: 'sourdaw:project:1', projectId: 'pid-other' });

        expect(outcome).toBe('committed');
        expect(saveProjectBeforeReplacement).toHaveBeenCalledWith({
            shouldContinue: expect.any(Function),
            targetRecentKey: 'sourdaw:project:1',
            targetRecentProjectId: 'pid-other',
        });
        const preSaveOptions = vi.mocked(saveProjectBeforeReplacement).mock.calls[0]?.[0];
        const loadOptions = vi.mocked(loadRecentProject).mock.calls[0]?.[1];
        expect(loadRecentProject).toHaveBeenCalledWith(
            'sourdaw:project:1',
            expect.objectContaining({
                outgoingProject: 'discard',
                shouldProceed: preSaveOptions?.shouldContinue,
            })
        );
        expect(loadOptions?.shouldProceed?.()).toBe(true);
        pendingProjectReplacements.withdraw();
        expect(loadOptions?.shouldProceed?.()).toBe(false);
    });

    it('returns cancelled when saveProjectBeforeReplacement answers stay', async () => {
        vi.mocked(saveProjectBeforeReplacement).mockResolvedValue('stay');

        const outcome = await openStoredProject({ key: 'sourdaw:project:2' });

        expect(outcome).toBe('cancelled');
        expect(loadRecentProject).not.toHaveBeenCalled();
    });

    it('returns aborted when superseded while awaiting pre-switch save', async () => {
        const preSave = Promise.withResolvers<'save-closed-takes'>();
        vi.mocked(saveProjectBeforeReplacement).mockReturnValue(preSave.promise);

        const opening = openStoredProject({ key: 'sourdaw:project:2' });
        pendingProjectReplacements.withdraw();
        preSave.resolve('save-closed-takes');

        await expect(opening).resolves.toBe('aborted');
        expect(loadRecentProject).not.toHaveBeenCalled();
    });
});
