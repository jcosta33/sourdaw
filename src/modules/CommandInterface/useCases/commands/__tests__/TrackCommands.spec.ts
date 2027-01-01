import { beforeEach, describe, expect, it, vi } from 'vitest';

import { executeUserAppAction } from '#/modules/Command/useCases';

import { type CallableCommandEntry } from '../../searchCommandRegistry';
import { trackCommands } from '../TrackCommands';

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppAction: vi.fn().mockResolvedValue(undefined),
    executeUserAppAction: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    describeTrackFlatten: vi.fn(),
    removeTrack: vi.fn(),
}));
vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: { value: { tracks: [], selectedTrackId: null } },
    clipSelectionStore: { value: { selectedClipId: null, selectedClipIds: [], marqueeSelection: null } },
    resolveEligibleClipWriteTarget: vi.fn(),
}));
vi.mock('#/modules/Project/useCases', () => ({
    captureProjectTransitionAuthority: vi.fn(),
}));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn() }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/utils/Notification/promptUser', () => ({ promptUser: vi.fn() }));
vi.mock('../../selectionHelpers/getSelectedTrackId', () => ({ getSelectedTrackId: () => null }));

function runAction(command: CallableCommandEntry | undefined): void {
    if (!command || typeof command.action !== 'function') {
        throw new Error('Expected a callable command action');
    }

    command.action();
}

describe('trackCommands', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('dispatches a fresh createBus action for every add-bus invocation', () => {
        const command = trackCommands.find((candidate) => candidate.id === 'add-bus');

        runAction(command);
        runAction(command);

        expect(executeUserAppAction).toHaveBeenCalledTimes(2);
        const firstAction = vi.mocked(executeUserAppAction).mock.calls[0]?.[0];
        const secondAction = vi.mocked(executeUserAppAction).mock.calls[1]?.[0];
        expect(firstAction).toEqual({ type: 'createBus', payload: { name: 'Bus' } });
        expect(secondAction).toEqual({ type: 'createBus', payload: { name: 'Bus' } });
        expect(firstAction).not.toBe(secondAction);
        if (firstAction?.type !== 'createBus' || secondAction?.type !== 'createBus') {
            throw new Error('Expected createBus actions');
        }
        expect(firstAction.payload).not.toBe(secondAction.payload);
    });
});
