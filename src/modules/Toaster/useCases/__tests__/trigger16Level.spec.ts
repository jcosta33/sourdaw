import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ get16LevelsTarget: vi.fn(), triggerToasterPad: vi.fn(), startNoteRepeat: vi.fn() }));
vi.mock('../get16LevelsTarget', () => ({ get16LevelsTarget: mocks.get16LevelsTarget }));
vi.mock('../triggerPad', () => ({ triggerToasterPad: mocks.triggerToasterPad }));
vi.mock('../startNoteRepeat', () => ({ startNoteRepeat: mocks.startNoteRepeat }));

import { trigger16Level } from '../trigger16Level';

describe('trigger16Level', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('does nothing without a session', () => {
        mocks.get16LevelsTarget.mockReturnValue(null);
        trigger16Level(0, 'dev-1');
        trigger16Level(0, 'dev-1', { bpm: 120, rate: '1/16' });
        expect(mocks.triggerToasterPad).not.toHaveBeenCalled();
        expect(mocks.startNoteRepeat).not.toHaveBeenCalled();
    });

    it.each([
        ['tune', 0, 'tune', -21],
        ['tune', 15, 'tune', 24],
        ['decay', 0, 'decay', 1 / 16],
        ['decay', 15, 'decay', 1],
        ['filter', 0, 'filterCutoff', 20 * 1000 ** (1 / 16)],
        ['filter', 15, 'filterCutoff', 20000],
    ] as const)('maps %s cell %i to a single hit lock', (target, index, name, value) => {
        mocks.get16LevelsTarget.mockReturnValue({ padIndex: 5, target });
        trigger16Level(index, 'dev-1');
        expect(mocks.triggerToasterPad).toHaveBeenCalledWith('dev-1', 5, 127, { name, value });
    });

    it('keeps distinct same-frame hits and maps velocity without a lock', () => {
        mocks.get16LevelsTarget.mockReturnValue({ padIndex: 3, target: 'tune' });
        trigger16Level(0, 'dev-1');
        trigger16Level(15, 'dev-1');
        expect(mocks.triggerToasterPad.mock.calls).toEqual([
            ['dev-1', 3, 127, { name: 'tune', value: -21 }],
            ['dev-1', 3, 127, { name: 'tune', value: 24 }],
        ]);
        mocks.get16LevelsTarget.mockReturnValue({ padIndex: 3, target: 'velocity' });
        trigger16Level(0, 'dev-1');
        trigger16Level(15, 'dev-1');
        expect(mocks.triggerToasterPad).toHaveBeenNthCalledWith(3, 'dev-1', 3, 8);
        expect(mocks.triggerToasterPad).toHaveBeenNthCalledWith(4, 'dev-1', 3, 127);
        trigger16Level(7, 'dev-1');
        expect(mocks.triggerToasterPad).toHaveBeenNthCalledWith(5, 'dev-1', 3, 64);
        trigger16Level(7, 'dev-1', { bpm: 120, rate: '1/16' });
        expect(mocks.startNoteRepeat).toHaveBeenCalledWith('dev-1', 3, 64, 120, '1/16', undefined);
    });

    it('captures the same mapped lock for repeat', () => {
        mocks.get16LevelsTarget.mockReturnValue({ padIndex: 2, target: 'decay' });
        trigger16Level(2, 'dev-1', { bpm: 120, rate: '1/16' });
        expect(mocks.startNoteRepeat).toHaveBeenCalledWith('dev-1', 2, 127, 120, '1/16', {
            name: 'decay',
            value: 3 / 16,
        });
    });
});
