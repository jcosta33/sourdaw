import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    replaceProjectData: vi.fn(),
    clearLastProjectDirectoryBinding: vi.fn(),
    notifyUser: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

vi.mock('../../helpers/replaceProjectData', () => ({ replaceProjectData: mocks.replaceProjectData }));
vi.mock('../../helpers/normalizeLegacyProjectData', () => ({ normalizeLegacyProjectData: (value: unknown) => value }));
vi.mock('../../helpers/isHydratableProjectData', () => ({ isHydratableProjectData: () => true }));
vi.mock('../../helpers/runProjectLoadTransaction', () => ({ runProjectLoadTransaction: () => ({}) }));
vi.mock('../../../../repositories/project/projectDirectoryBinding', () => ({
    projectDirectoryBinding: { clearLastProjectDirectoryBinding: mocks.clearLastProjectDirectoryBinding },
}));

import { CURRENT_PROJECT_VERSION } from '../../../../models/ProjectData';
import { applyImportedProjectData } from '../applyImportedProjectData';

const importedProject = { meta: { projectId: 'imported-project' } };

describe('applyImportedProjectData', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.clearLastProjectDirectoryBinding.mockResolvedValue(undefined);
    });

    it('clears the imported project folder binding after a committed replacement', async () => {
        mocks.replaceProjectData.mockResolvedValue({ status: 'committed' });

        await expect(applyImportedProjectData({ data: importedProject })).resolves.toBe(true);

        expect(mocks.clearLastProjectDirectoryBinding).toHaveBeenCalledExactlyOnceWith('imported-project');
    });

    it('keeps the import and warns when the previous folder cannot be forgotten', async () => {
        mocks.replaceProjectData.mockResolvedValue({ status: 'committed' });
        mocks.clearLastProjectDirectoryBinding.mockRejectedValue(new Error('IndexedDB unavailable'));

        await expect(applyImportedProjectData({ data: importedProject })).resolves.toBe(true);

        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Project imported, but this browser could not update its startup folder.',
            'warning'
        );
    });

    it.each(['failed', 'aborted'])('leaves the folder binding alone when the replacement is %s', async (status) => {
        mocks.replaceProjectData.mockResolvedValue({ status });

        await expect(applyImportedProjectData({ data: importedProject })).resolves.toBe(false);

        expect(mocks.clearLastProjectDirectoryBinding).not.toHaveBeenCalled();
    });

    it('forwards the caller continuation check to replaceProjectData', async () => {
        const replacement = Promise.withResolvers<void>();
        let isStillChosen = true;
        let checkBeforeWithdrawal: boolean | undefined;
        let checkAfterWithdrawal: boolean | undefined;
        mocks.replaceProjectData.mockImplementationOnce(
            async ({ shouldProceed }: { shouldProceed?: () => boolean }) => {
                checkBeforeWithdrawal = shouldProceed?.();
                await replacement.promise;
                checkAfterWithdrawal = shouldProceed?.();
                return { status: 'aborted' };
            }
        );

        const applied = applyImportedProjectData({
            data: importedProject,
            shouldProceed: () => isStillChosen,
        });
        isStillChosen = false;
        replacement.resolve();

        await expect(applied).resolves.toBe(false);
        expect(checkBeforeWithdrawal).toBe(true);
        expect(checkAfterWithdrawal).toBe(false);
        expect(mocks.replaceProjectData).toHaveBeenCalledWith(
            expect.objectContaining({ shouldProceed: expect.any(Function) })
        );
        expect(mocks.clearLastProjectDirectoryBinding).not.toHaveBeenCalled();
    });

    it('refuses a project payload with a version above CURRENT_PROJECT_VERSION without calling replaceProjectData', async () => {
        await expect(
            applyImportedProjectData({ data: { version: CURRENT_PROJECT_VERSION + 1, futureField: true } })
        ).resolves.toBe(false);

        expect(mocks.replaceProjectData).not.toHaveBeenCalled();
        expect(mocks.clearLastProjectDirectoryBinding).not.toHaveBeenCalled();
    });
});
