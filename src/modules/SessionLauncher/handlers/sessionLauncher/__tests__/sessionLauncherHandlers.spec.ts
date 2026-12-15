import { describe, it, expect, vi, beforeEach } from 'vitest';

import { handleToggleLoopRecord } from '../handleToggleLoopRecord';
import { handleTriggerScene } from '../handleTriggerScene';

const mocks = vi.hoisted(() => ({
    toggleRecord: vi.fn(),
    changeLoopHistory: vi.fn(),
    triggerScene: vi.fn(),
}));

vi.mock('../../../useCases/loopStation/changeLoopHistory', () => ({ changeLoopHistory: mocks.changeLoopHistory }));
vi.mock('../../../useCases/loopStation/toggleRecord', () => ({ toggleRecord: mocks.toggleRecord }));
vi.mock('../../../useCases/loopStation/triggerScene', () => ({ triggerScene: mocks.triggerScene }));

describe('Session Launcher Handlers', () => {
    beforeEach(() => vi.clearAllMocks());

    it('handleToggleLoopRecord delegates to use case with slot id', async () => {
        await handleToggleLoopRecord.execute({ type: 'toggleLoopRecord', payload: { slotId: 'slot-1' } });
        expect(mocks.toggleRecord).toHaveBeenCalledWith('slot-1', undefined);
        expect(handleToggleLoopRecord.describe({ type: 'toggleLoopRecord', payload: { slotId: 'slot-1' } })).toEqual({
            label: 'Toggle Loop Record',
        });
    });

    it('forwards optional overdub feedback on the existing Record action', async () => {
        await handleToggleLoopRecord.execute({ type: 'toggleLoopRecord', payload: { slotId: 'slot-1', feedback: 45 } });
        expect(mocks.toggleRecord).toHaveBeenCalledExactlyOnceWith('slot-1', 45);
    });

    it.each(['undo', 'redo'] as const)('forwards %s to slot history without starting Record', async (direction) => {
        await handleToggleLoopRecord.execute({ type: 'toggleLoopRecord', payload: { slotId: 'slot-1', direction } });
        expect(mocks.changeLoopHistory).toHaveBeenCalledExactlyOnceWith('slot-1', direction);
        expect(mocks.toggleRecord).not.toHaveBeenCalled();
    });

    it('handleTriggerScene delegates to use case with column', async () => {
        await handleTriggerScene.execute({ type: 'triggerScene', payload: { column: 2 } });
        expect(mocks.triggerScene).toHaveBeenCalledWith(2);
        expect(handleTriggerScene.describe({ type: 'triggerScene', payload: { column: 2 } })).toEqual({
            label: 'Trigger Scene',
        });
    });
});
