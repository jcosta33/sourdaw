import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type AgentRenderReceipt } from '#/utils/agentRenderReceipt';
import { type AppAction } from '#/utils/handlerContract';

import { getRenderReceiptAdmissionFailure } from '../getRenderReceiptAdmissionFailure';
import { retainedRenderReceipts } from '../retainedRenderReceipts';

type AdmitAgentRenderReceipt = typeof import('#/modules/Arrangement/useCases').admitAgentRenderReceipt;
type AgentSectionRenderArtifact = ReturnType<
    typeof import('#/modules/AudioRendering/useCases').getAgentSectionRenderArtifacts
>[number];

const mocks = vi.hoisted(() => ({
    admitReceipt: vi.fn<AdmitAgentRenderReceipt>(),
    getArtifacts: vi.fn<() => Pick<AgentSectionRenderArtifact, 'jobId'>[]>(),
}));

vi.mock('#/modules/Arrangement/useCases', () => ({ admitAgentRenderReceipt: mocks.admitReceipt }));
vi.mock('#/modules/AudioRendering/useCases', () => ({ getAgentSectionRenderArtifacts: mocks.getArtifacts }));

const RUN_ID = 'run-render-receipt';
const RENDER_PROVENANCE = {
    jobId: 'job-verse',
    sectionId: 'section-verse',
    sectionName: 'Verse',
    startBeat: 8,
    endBeat: 16,
    sampleRate: 44_100,
    tailSeconds: 0,
    sourceRevision: 'revision-1',
};

const gatedAction = {
    type: 'bounceSelection',
    payload: {
        trackId: 'track-verse',
        startBeat: RENDER_PROVENANCE.startBeat,
        endBeat: RENDER_PROVENANCE.endBeat,
    },
} satisfies AppAction;

const renderedReceipt = {
    phase: 'rendered',
    owner: { runId: RUN_ID, workId: 'render-work', leaseId: 'render-lease', cancellationGeneration: 0 },
    provenance: RENDER_PROVENANCE,
    contentAddress: 'content-address-1',
    frameCount: 4,
    channelCount: 2,
    renderedAt: 10,
} satisfies AgentRenderReceipt;

const liveRun = { runId: RUN_ID, cancellationGeneration: 0 };
const rejectionPrefix = `Rendered section ${RENDER_PROVENANCE.jobId} no longer admits bounceSelection`;

describe('getRenderReceiptAdmissionFailure', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.admitReceipt.mockReturnValue({ status: 'admitted', action: gatedAction });
        mocks.getArtifacts.mockReturnValue([{ jobId: RENDER_PROVENANCE.jobId }]);
    });

    afterEach(() => {
        retainedRenderReceipts.releaseRun(RUN_ID);
    });

    it('returns a stale failure when the live revision moved past a retained receipt', () => {
        retainedRenderReceipts.retain(RUN_ID, renderedReceipt);
        mocks.admitReceipt.mockReturnValue({ status: 'rejected', reason: 'stale-revision' });

        expect(getRenderReceiptAdmissionFailure({ runId: RUN_ID, liveRun, actions: [gatedAction] })).toEqual({
            reason: `${rejectionPrefix} (stale-revision)`,
            stale: true,
        });
    });

    it('returns a non-stale failure when a retained receipt artifact shape differs', () => {
        retainedRenderReceipts.retain(RUN_ID, renderedReceipt);
        mocks.admitReceipt.mockReturnValue({ status: 'rejected', reason: 'artifact-shape-mismatch' });

        expect(getRenderReceiptAdmissionFailure({ runId: RUN_ID, liveRun, actions: [gatedAction] })).toEqual({
            reason: `${rejectionPrefix} (artifact-shape-mismatch)`,
            stale: false,
        });
    });

    it('releases a retained receipt whose rendered artifact is gone and leaves the mutation ordinary', () => {
        retainedRenderReceipts.retain(RUN_ID, renderedReceipt);
        mocks.getArtifacts.mockReturnValue([]);

        expect(getRenderReceiptAdmissionFailure({ runId: RUN_ID, liveRun, actions: [gatedAction] })).toBeNull();
        expect(retainedRenderReceipts.getRetained(RUN_ID)).toEqual([]);
        expect(mocks.admitReceipt).not.toHaveBeenCalled();
    });

    it('returns null when no action is render-receipt-gated', () => {
        retainedRenderReceipts.retain(RUN_ID, renderedReceipt);
        const ordinaryAction = {
            type: 'setTrackGain',
            payload: { trackId: 'track-verse', gain: 0.8, expectedGain: 1 },
        } satisfies AppAction;

        expect(getRenderReceiptAdmissionFailure({ runId: RUN_ID, liveRun, actions: [ordinaryAction] })).toBeNull();
        expect(mocks.getArtifacts).not.toHaveBeenCalled();
        expect(mocks.admitReceipt).not.toHaveBeenCalled();
    });
});
