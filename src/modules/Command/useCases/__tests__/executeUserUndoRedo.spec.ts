import { beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    AppActionBlockedError,
    AppActionCommittedError,
    AppActionConflictError,
} from '../../errors/AppActionExecutionError';
import { executeUserRedo } from '../executeUserRedo';
import { executeUserUndo } from '../executeUserUndo';
import { redo } from '../redo';
import { undo } from '../undo';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn() },
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('../undo', () => ({
    undo: vi.fn(),
}));

vi.mock('../redo', () => ({
    redo: vi.fn(),
}));

function expectLoggedErrorWithCause(expectedMessage: string, expectedCause: unknown): void {
    expect(logger.error).toHaveBeenCalledTimes(1);
    const logged = vi.mocked(logger.error).mock.calls[0]?.[0];
    if (!(logged instanceof Error)) {
        throw new Error('Expected logger.error to receive an Error instance');
    }
    expect(logged.message).toBe(expectedMessage);
    expect(logged.cause).toBe(expectedCause);
}

describe('executeUserUndo and executeUserRedo', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(undo).mockResolvedValue({ headConsumed: true });
        vi.mocked(redo).mockResolvedValue(undefined);
    });

    it.each([
        {
            name: 'executeUserUndo',
            label: 'Undo',
            run: executeUserUndo,
            core: undo,
        },
        {
            name: 'executeUserRedo',
            label: 'Redo',
            run: executeUserRedo,
            core: redo,
        },
    ])('$name logs and notifies on an unexpected rejection', async ({ label, run, core }) => {
        const failure = new Error('storage write crashed');
        vi.mocked(core).mockRejectedValueOnce(failure);

        await expect(run()).resolves.toBeUndefined();

        expectLoggedErrorWithCause(`${label} failed`, failure);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            `${label} couldn't be applied. Check your project before continuing.`,
            'error'
        );
    });

    it.each([
        {
            name: 'executeUserUndo',
            label: 'Undo',
            run: executeUserUndo,
            core: undo,
        },
        {
            name: 'executeUserRedo',
            label: 'Redo',
            run: executeUserRedo,
            core: redo,
        },
    ])('$name reports that $label applied when AppActionCommittedError rejects', async ({ label, run, core }) => {
        const committedError = new AppActionCommittedError('moveClip', new Error('post-commit failed'));
        vi.mocked(core).mockRejectedValueOnce(committedError);

        await expect(run()).resolves.toBeUndefined();

        expectLoggedErrorWithCause(`${label} failed`, committedError);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            `${label} was applied, but a follow-up step failed. Check your project before continuing.`,
            'error'
        );
    });

    it.each([
        {
            name: 'executeUserUndo',
            run: executeUserUndo,
            core: undo,
            error: new AppActionConflictError('reverseClip', 'Already shown.', { reported: true }),
        },
        {
            name: 'executeUserUndo',
            run: executeUserUndo,
            core: undo,
            error: new AppActionBlockedError('undoReplay', 'Missing audio buffer.', { reported: true }),
        },
        {
            name: 'executeUserRedo',
            run: executeUserRedo,
            core: redo,
            error: new AppActionConflictError('reverseClip', 'Already shown.', { reported: true }),
        },
        {
            name: 'executeUserRedo',
            run: executeUserRedo,
            core: redo,
            error: new AppActionBlockedError('undoReplay', 'Missing audio buffer.', { reported: true }),
        },
    ])('$name stays silent when $error.name was already reported', async ({ run, core, error }) => {
        vi.mocked(core).mockRejectedValueOnce(error);

        await expect(run()).resolves.toBeUndefined();

        expect(logger.error).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it.each([
        {
            name: 'executeUserUndo',
            label: 'Undo',
            run: executeUserUndo,
            core: undo,
        },
        {
            name: 'executeUserRedo',
            label: 'Redo',
            run: executeUserRedo,
            core: redo,
        },
    ])('$name logs and notifies on an unreported AppActionConflictError', async ({ label, run, core }) => {
        const conflict = new AppActionConflictError('reverseClip', 'Unexpected conflict');
        vi.mocked(core).mockRejectedValueOnce(conflict);

        await expect(run()).resolves.toBeUndefined();

        expectLoggedErrorWithCause(`${label} failed`, conflict);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            `${label} couldn't be applied. Check your project before continuing.`,
            'error'
        );
    });

    it('forwards options to undo and says nothing on success', async () => {
        const onCommitted = vi.fn();
        const options = { onCommitted, stepOverConflicts: false };

        await expect(executeUserUndo(options)).resolves.toBeUndefined();

        expect(undo).toHaveBeenCalledExactlyOnceWith(options);
        expect(logger.error).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('forwards options to redo and says nothing on success', async () => {
        const onCommitted = vi.fn();
        const options = { onCommitted, stepOverConflicts: false };

        await expect(executeUserRedo(options)).resolves.toBeUndefined();

        expect(redo).toHaveBeenCalledExactlyOnceWith(options);
        expect(logger.error).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
    });
});
