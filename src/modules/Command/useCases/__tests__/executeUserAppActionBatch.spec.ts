import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    AppActionAdmissionRefusedError,
    AppActionBlockedError,
    AppActionConflictError,
    AppActionNotDispatchedError,
} from '../../errors/AppActionExecutionError';
import { executeAppActionBatch } from '../executeAppActionBatch';
import { executeUserAppActionBatch } from '../executeUserAppActionBatch';
import { PROJECT_REPAIR_REQUIRED_MESSAGE } from '../isProjectMutationAllowed';

vi.mock('../executeAppActionBatch', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../executeAppActionBatch')>()),
    executeAppActionBatch: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

const sampleBatch = [
    { type: 'addTrack', payload: { id: 'vca-1', name: 'VCA 1', kind: 'vca', select: false } },
    { type: 'setTrackVca', payload: { trackId: 'track-1', vcaTrackId: 'vca-1', expectedVcaTrackId: null } },
] as const;

describe('executeUserAppActionBatch', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        agentProjectRepairStateStore.set(null);
        vi.mocked(executeAppActionBatch).mockResolvedValue({ status: 'committed', actions: [] });
    });

    afterEach(() => {
        agentProjectRepairStateStore.set(null);
    });

    it('forwards actions and options, assigns a groupId for multi-action batches, and stays silent when committed', async () => {
        const options = { groupLabel: 'Create VCA' };

        await expect(executeUserAppActionBatch(sampleBatch, options)).resolves.toBeUndefined();

        expect(executeAppActionBatch).toHaveBeenCalledWith(sampleBatch, {
            groupLabel: 'Create VCA',
            groupId: expect.any(String),
        });
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('turns a conflicted batch result into a warning notification and resolves', async () => {
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'conflicted',
            reason: 'Action batch conflicts with locked production intent',
            actions: [],
        });

        await expect(executeUserAppActionBatch(sampleBatch)).resolves.toBeUndefined();

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Add track was refused: Action batch conflicts with locked production intent.',
            'warning'
        );
    });

    it('reports the repair requirement when a conflicted batch hits a repair-required project', async () => {
        agentProjectRepairStateStore.set({
            audioGraphValid: false,
            detectedRevision: 'revision-1',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [],
            status: 'repair-required',
        });
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'conflicted',
            reason: PROJECT_REPAIR_REQUIRED_MESSAGE,
            actions: [],
        });

        await executeUserAppActionBatch(sampleBatch);

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(PROJECT_REPAIR_REQUIRED_MESSAGE, 'warning');
    });

    it('shows the actionable reason for a blocked tempo batch and generic warning for other blocked batches', async () => {
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'conflicted',
            reason: 'Stop Loop Station capture before changing tempo.',
            actions: [],
            blocked: true,
        });

        await executeUserAppActionBatch([{ type: 'setTempo', payload: { bpm: 130 } }]);
        expect(notifyUser).toHaveBeenCalledWith('Stop Loop Station capture before changing tempo.', 'warning');

        vi.mocked(notifyUser).mockClear();
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'conflicted',
            reason: 'Internal transient reason',
            actions: [],
            blocked: true,
        });

        await executeUserAppActionBatch(sampleBatch);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            "Add track was refused because the project can't be changed right now.",
            'warning'
        );
    });

    it('turns thrown conflict and admission refusal errors into warning notifications', async () => {
        vi.mocked(executeAppActionBatch).mockRejectedValueOnce(
            new AppActionConflictError('addTrack', 'Track id already exists')
        );
        await executeUserAppActionBatch(sampleBatch);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Add track was refused: Track id already exists.',
            'warning'
        );

        vi.mocked(notifyUser).mockClear();
        vi.mocked(executeAppActionBatch).mockRejectedValueOnce(
            new AppActionAdmissionRefusedError('addTrack', 'Production brief is locked')
        );
        await executeUserAppActionBatch(sampleBatch);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            "Add track was refused because the project can't be changed right now.",
            'warning'
        );

        vi.mocked(notifyUser).mockClear();
        vi.mocked(executeAppActionBatch).mockRejectedValueOnce(
            new AppActionBlockedError('addTrack', 'Internal reason')
        );
        await executeUserAppActionBatch(sampleBatch);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            "Add track was refused because the project can't be changed right now.",
            'warning'
        );
    });

    it('turns a rejected batch result into a warning notification and resolves', async () => {
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'rejected',
            reason: 'Batch admission refused',
            actions: [],
        });

        await expect(executeUserAppActionBatch(sampleBatch)).resolves.toBeUndefined();

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Add track was refused: Batch admission refused.',
            'warning'
        );
    });

    it('throws on failed and ambiguous batch results without notifying', async () => {
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'failed',
            reason: 'Verification failed after commit',
            actions: [],
        });

        await expect(executeUserAppActionBatch(sampleBatch)).rejects.toThrow('Verification failed after commit');
        expect(notifyUser).not.toHaveBeenCalled();

        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'ambiguous',
            reason: 'Document commit state is ambiguous',
            actions: [],
        });

        await expect(executeUserAppActionBatch(sampleBatch)).rejects.toThrow('Document commit state is ambiguous');
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('rethrows failures that are not conflicts without notifying', async () => {
        const error = new AppActionNotDispatchedError('addTrack');
        vi.mocked(executeAppActionBatch).mockRejectedValueOnce(error);

        await expect(executeUserAppActionBatch(sampleBatch)).rejects.toBe(error);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('stays quiet when a conflicted batch result is already reported', async () => {
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'conflicted',
            reason: 'Already shown to the user.',
            actions: [],
            reported: true,
        });

        await expect(executeUserAppActionBatch(sampleBatch)).resolves.toBeUndefined();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('stays quiet when a thrown AppActionConflictError is already reported', async () => {
        vi.mocked(executeAppActionBatch).mockRejectedValueOnce(
            new AppActionConflictError('detectTransients', 'Already shown to the user.', { reported: true })
        );

        await expect(executeUserAppActionBatch(sampleBatch)).resolves.toBeUndefined();
        expect(notifyUser).not.toHaveBeenCalled();
    });
});
