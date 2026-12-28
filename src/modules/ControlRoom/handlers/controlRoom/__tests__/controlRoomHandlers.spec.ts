import { beforeEach, describe, expect, it, vi } from 'vitest';

import { auditionOutputStore } from '../../../stores/auditionOutput';
import { switchMonitor } from '../../../useCases/controlRoom/switchMonitor';
import { toggleDim } from '../../../useCases/controlRoom/toggleDim';
import { toggleMono } from '../../../useCases/controlRoom/toggleMono';
import { handleSetAuditionOutput } from '../handleSetAuditionOutput';
import { handleSwitchMonitor } from '../handleSwitchMonitor';
import { handleToggleControlRoomDim } from '../handleToggleControlRoomDim';
import { handleToggleControlRoomMono } from '../handleToggleControlRoomMono';

vi.mock('../../../useCases/controlRoom/switchMonitor', () => ({ switchMonitor: vi.fn() }));
vi.mock('../../../useCases/controlRoom/toggleDim', () => ({ toggleDim: vi.fn() }));
vi.mock('../../../useCases/controlRoom/toggleMono', () => ({ toggleMono: vi.fn() }));

describe('controlRoomHandlers', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('sets the session audition output through the action handler', async () => {
        auditionOutputStore.set('main');
        await handleSetAuditionOutput.execute({ type: 'setAuditionOutput', payload: { destination: 'cue' } });
        expect(auditionOutputStore.value).toBe('cue');
        await handleSetAuditionOutput.execute({ type: 'setAuditionOutput', payload: { destination: 'main' } });
        expect(auditionOutputStore.value).toBe('main');
        expect(handleSetAuditionOutput.undoable).toBe(false);
    });

    it('should switch monitor output', async () => {
        await handleSwitchMonitor.execute({ type: 'switchMonitor', payload: { monitorId: 'mon-1' } });

        expect(switchMonitor).toHaveBeenCalledWith('mon-1');
    });

    it('should toggle dim monitoring', async () => {
        await handleToggleControlRoomDim.execute({ type: 'toggleControlRoomDim', payload: undefined });

        expect(toggleDim).toHaveBeenCalledTimes(1);
    });

    it('should toggle mono monitoring', async () => {
        await handleToggleControlRoomMono.execute({ type: 'toggleControlRoomMono', payload: undefined });

        expect(toggleMono).toHaveBeenCalledTimes(1);
    });
});
