import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    AppActionAdmissionRefusedError,
    AppActionBlockedError,
    AppActionConflictError,
    AppActionNotDispatchedError,
    AppActionProtectionRefusedError,
} from '../../errors/AppActionExecutionError';
import { executeAppAction } from '../executeAppAction';
import { executeUserAppAction } from '../executeUserAppAction';
import { PROJECT_REPAIR_REQUIRED_MESSAGE } from '../isProjectMutationAllowed';

vi.mock('../executeAppAction', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../executeAppAction')>()),
    executeAppAction: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

describe('executeUserAppAction', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        agentProjectRepairStateStore.set(null);
        vi.mocked(executeAppAction).mockResolvedValue(undefined);
    });

    afterEach(() => {
        agentProjectRepairStateStore.set(null);
    });

    it('turns a refusal into one warning notification and resolves', async () => {
        vi.mocked(executeAppAction).mockRejectedValueOnce(new AppActionConflictError('addTrack'));

        await expect(
            executeUserAppAction({ type: 'addTrack', payload: { name: 'New track', kind: 'audio' } })
        ).resolves.toBeUndefined();

        expect(notifyUser).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledWith(
            "Add track was refused because the project can't be changed right now.",
            'warning'
        );
    });

    it('shows the actionable reason for a transient blocked action', async () => {
        vi.mocked(executeAppAction).mockRejectedValueOnce(
            new AppActionBlockedError('setTempo', 'Stop Loop Station capture before changing tempo.')
        );
        await executeUserAppAction({ type: 'setTempo', payload: { bpm: 130 } });
        expect(notifyUser).toHaveBeenCalledWith('Stop Loop Station capture before changing tempo.', 'warning');
    });

    it('retains the generic warning for other blocked actions', async () => {
        vi.mocked(executeAppAction).mockRejectedValueOnce(new AppActionBlockedError('addTrack', 'Internal reason'));
        await executeUserAppAction({ type: 'addTrack', payload: { name: 'New track', kind: 'audio' } });
        expect(notifyUser).toHaveBeenCalledWith(
            "Add track was refused because the project can't be changed right now.",
            'warning'
        );
    });

    it('says why a pitch commit was refused', async () => {
        const reason = "The pitch edit wasn't committed: the clip's audio changed while it was rendering. Try again.";
        vi.mocked(executeAppAction).mockRejectedValueOnce(new AppActionConflictError('commitPitchEdit', reason));

        await executeUserAppAction({
            type: 'commitPitchEdit',
            payload: {
                clipId: 'c1',
                segments: [],
                contour: { points: [], sample_rate: 44100, hop_size: 256 },
            },
        });

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(`Commit pitch edit was refused: ${reason}`, 'warning');
    });

    it('names the protected target when a locked clip or frozen track refused the action', async () => {
        vi.mocked(executeAppAction).mockRejectedValueOnce(
            new AppActionProtectionRefusedError('reverseClip', 'Clip "verse" is locked')
        );

        await executeUserAppAction({ type: 'reverseClip', payload: { clipId: 'verse' } });

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Reverse clip was refused: Clip "verse" is locked.',
            'warning'
        );
    });

    it('keeps the generic warning for a protection refusal that states no reason', async () => {
        vi.mocked(executeAppAction).mockRejectedValueOnce(new AppActionProtectionRefusedError('reverseClip'));

        await executeUserAppAction({ type: 'reverseClip', payload: { clipId: 'verse' } });

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            "Reverse clip was refused because the project can't be changed right now.",
            'warning'
        );
    });

    it('shows the handler conflict reason when a plain conflict error carries one', async () => {
        vi.mocked(executeAppAction).mockRejectedValueOnce(
            new AppActionConflictError('stripSilence', 'The clip is locked')
        );

        await executeUserAppAction({ type: 'stripSilence', payload: { clipId: 'clip-1' } });

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith('Strip silence was refused: The clip is locked.', 'warning');
    });

    it('does not append a second period when a conflict reason already ends with one', async () => {
        vi.mocked(executeAppAction).mockRejectedValueOnce(
            new AppActionConflictError('removeDevice', 'The recorded Grinder removal owner changed.')
        );

        await executeUserAppAction({
            type: 'removeDevice',
            payload: { deviceId: 'device-1', expectedTrackId: 'track-1' },
        });

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Remove device was refused: The recorded Grinder removal owner changed.',
            'warning'
        );
    });

    it('falls back to the generic warning when a conflict reason is whitespace only', async () => {
        vi.mocked(executeAppAction).mockRejectedValueOnce(new AppActionConflictError('stripSilence', '   '));

        await executeUserAppAction({ type: 'stripSilence', payload: { clipId: 'clip-1' } });

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            "Strip silence was refused because the project can't be changed right now.",
            'warning'
        );
    });

    it('falls back to the generic warning when a conflict reason is a kebab-case machine code', async () => {
        vi.mocked(executeAppAction).mockRejectedValueOnce(
            new AppActionConflictError('extractGroove', 'source-revision-mismatch')
        );

        await executeUserAppAction({ type: 'extractGroove', payload: { clipId: 'clip-1' } });

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            "Extract groove was refused because the project can't be changed right now.",
            'warning'
        );
    });

    it('does not append a period when a conflict reason already ends with an exclamation mark', async () => {
        vi.mocked(executeAppAction).mockRejectedValueOnce(
            new AppActionConflictError('removeDevice', 'Stop playback first!')
        );

        await executeUserAppAction({
            type: 'removeDevice',
            payload: { deviceId: 'device-1', expectedTrackId: 'track-1' },
        });

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Remove device was refused: Stop playback first!',
            'warning'
        );
    });

    it('keeps the generic warning for an admission refusal even when it carries a reason', async () => {
        vi.mocked(executeAppAction).mockRejectedValueOnce(
            new AppActionAdmissionRefusedError('addTrack', 'Production brief is locked')
        );

        await executeUserAppAction({ type: 'addTrack', payload: { name: 'New track', kind: 'audio' } });

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            "Add track was refused because the project can't be changed right now.",
            'warning'
        );
    });

    it('reports the repair requirement for an admission refusal carrying a reason when repair is required', async () => {
        agentProjectRepairStateStore.set({
            audioGraphValid: false,
            detectedRevision: 'revision-1',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [],
            status: 'repair-required',
        });
        vi.mocked(executeAppAction).mockRejectedValueOnce(
            new AppActionAdmissionRefusedError('addTrack', 'Production brief is locked')
        );

        await executeUserAppAction({ type: 'addTrack', payload: { name: 'New track', kind: 'audio' } });

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(PROJECT_REPAIR_REQUIRED_MESSAGE, 'warning');
    });

    it('humanizes the label of an action type missing from ACTION_LABELS', async () => {
        vi.mocked(executeAppAction).mockRejectedValueOnce(new AppActionConflictError('addSidechainRoute'));

        await executeUserAppAction({
            type: 'addSidechainRoute',
            payload: { sourceTrackId: 'source', targetTrackId: 'target' },
        });

        expect(notifyUser).toHaveBeenCalledWith(
            "Add sidechain route was refused because the project can't be changed right now.",
            'warning'
        );
        expect(vi.mocked(notifyUser).mock.calls[0]?.[0]).not.toContain('addSidechainRoute');
    });

    it('reports the repair requirement when that is what closed the gate', async () => {
        agentProjectRepairStateStore.set({
            audioGraphValid: false,
            detectedRevision: 'revision-1',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [],
            status: 'repair-required',
        });
        vi.mocked(executeAppAction).mockRejectedValueOnce(new AppActionConflictError('addTrack'));

        await executeUserAppAction({ type: 'addTrack', payload: { name: 'New track', kind: 'audio' } });

        expect(notifyUser).toHaveBeenCalledWith(PROJECT_REPAIR_REQUIRED_MESSAGE, 'warning');
    });

    it('rethrows every failure that is not a refusal', async () => {
        const error = new AppActionNotDispatchedError('addTrack');
        vi.mocked(executeAppAction).mockRejectedValueOnce(error);

        await expect(
            executeUserAppAction({ type: 'addTrack', payload: { name: 'New track', kind: 'audio' } })
        ).rejects.toBe(error);

        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('says nothing when the action executes', async () => {
        await executeUserAppAction({ type: 'addTrack', payload: { name: 'New track', kind: 'audio' } });

        expect(executeAppAction).toHaveBeenCalledWith(
            { type: 'addTrack', payload: { name: 'New track', kind: 'audio' } },
            undefined
        );
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('stays quiet when AppActionConflictError is already reported', async () => {
        vi.mocked(executeAppAction).mockRejectedValueOnce(
            new AppActionConflictError('detectTransients', 'Already shown to the user.', { reported: true })
        );

        await expect(
            executeUserAppAction({ type: 'detectTransients', payload: { clipId: 'clip-1' } })
        ).resolves.toBeUndefined();

        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('stays quiet when AppActionBlockedError is already reported', async () => {
        vi.mocked(executeAppAction).mockRejectedValueOnce(
            new AppActionBlockedError('detectTransients', 'Already shown to the user.', { reported: true })
        );

        await expect(
            executeUserAppAction({ type: 'detectTransients', payload: { clipId: 'clip-1' } })
        ).resolves.toBeUndefined();

        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('still warns when AppActionConflictError has no reported option', async () => {
        vi.mocked(executeAppAction).mockRejectedValueOnce(
            new AppActionConflictError('detectTransients', 'Transient detection was cancelled')
        );

        await expect(
            executeUserAppAction({ type: 'detectTransients', payload: { clipId: 'clip-1' } })
        ).resolves.toBeUndefined();

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Detect transients was refused: Transient detection was cancelled.',
            'warning'
        );
    });
});
