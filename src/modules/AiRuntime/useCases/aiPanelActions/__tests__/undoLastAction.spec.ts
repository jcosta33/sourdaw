import { describe, it, expect, vi, beforeEach } from 'vitest';

import { undoLastAction } from '../undoLastAction';

const mocks = vi.hoisted(() => ({
    executeUserUndo: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: vi.fn(),
    executeUserUndo: mocks.executeUserUndo,
}));

describe('undoLastAction', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('calls executeUserUndo from Command module', () => {
        undoLastAction();
        expect(mocks.executeUserUndo).toHaveBeenCalledTimes(1);
    });
});
