import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    executeUserAppAction: vi.fn().mockResolvedValue(undefined),
    getTrackState: vi.fn<(typeof trackStateRepo)['getTrackState']>(),
    resolveEligibleClipWriteTarget: vi.fn<(typeof resolverModule)['resolveEligibleClipWriteTarget']>(),
}));

vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: mocks.executeUserAppAction,
}));
vi.mock('../../../repositories/track/getTrackState', () => ({ getTrackState: mocks.getTrackState }));
vi.mock('../../../stores/resolveEligibleClipWriteTarget', () => ({
    resolveEligibleClipWriteTarget: mocks.resolveEligibleClipWriteTarget,
}));

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Clip } from '../../../models/Track';
import { splitClipWithUndo } from '../splitClipWithUndo';

import type * as trackStateRepo from '../../../repositories/track/getTrackState';
import type * as resolverModule from '../../../stores/resolveEligibleClipWriteTarget';

function setState(clips: Clip[]): void {
    mocks.getTrackState.mockReturnValue({
        tracks: [TrackDummy.create({ id: 't1', clips })],
        selectedTrackId: 't1',
    });
}

describe('splitClipWithUndo', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.resolveEligibleClipWriteTarget.mockReturnValue({ status: 'eligible', trackId: 't1', clipId: 'c1' });
    });

    it('does nothing when splitBeat is not finite', () => {
        setState([ClipDummy.create({ id: 'c1', trackId: 't1', startBeat: 0, endBeat: 8 })]);
        splitClipWithUndo('c1', Number.NaN);
        expect(mocks.resolveEligibleClipWriteTarget).not.toHaveBeenCalled();
        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it('does nothing when the clip does not exist', () => {
        setState([]);
        splitClipWithUndo('missing', 2);
        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it('rejects an ineligible owner without dispatching splitClip', () => {
        setState([ClipDummy.create({ id: 'c1', trackId: 't1', startBeat: 0, endBeat: 8 })]);
        mocks.resolveEligibleClipWriteTarget.mockReturnValue({ status: 'ineligible' });

        splitClipWithUndo('c1', 4);

        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it.each(['audio', 'midi'] as const)('routes eligible %s clip splits through executeUserAppAction', (clipType) => {
        setState([ClipDummy.create({ id: 'c1', trackId: 't1', type: clipType, startBeat: 0, endBeat: 8 })]);

        splitClipWithUndo('c1', 4);

        expect(mocks.executeUserAppAction).toHaveBeenCalledWith(
            { type: 'splitClip', payload: { clipId: 'c1', beat: 4 } },
            { source: 'manual' }
        );
    });
});
