import { describe, it, expect, vi, beforeEach } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';

import { notifyUser } from '../notifyUser';

const { emit } = vi.hoisted(() => ({
    emit: vi.fn(),
}));

describe('notifyUser', () => {
    beforeEach(() => {
        injectDependencies(notifyUser, { eventBus: { emit } });
        emit.mockClear();
    });

    it('should emit ui.notify with message and default info level', () => {
        notifyUser('Hello');

        expect(emit).toHaveBeenCalledWith('ui.notify', { message: 'Hello', level: 'info' });
    });

    it('should emit ui.notify with the given level', () => {
        notifyUser('Done', 'success');

        expect(emit).toHaveBeenCalledWith('ui.notify', { message: 'Done', level: 'success' });
    });

    it('emits an optional contextual action with the notification', () => {
        const action = { label: 'Undo', isValid: () => true, execute: vi.fn() };
        notifyUser('Action available', 'info', action);

        expect(emit).toHaveBeenCalledWith('ui.notify', { message: 'Action available', level: 'info', action });
    });

    it('emits secondaryActions when provided as a non-empty array', () => {
        const primary = { label: 'Try again', isValid: () => true, execute: vi.fn() };
        const secondary = [{ label: 'Download copy', isValid: () => true, execute: vi.fn() }];
        notifyUser('Could not save', 'error', primary, secondary);

        expect(emit).toHaveBeenCalledWith('ui.notify', {
            message: 'Could not save',
            level: 'error',
            action: primary,
            secondaryActions: secondary,
        });
    });

    it('omits secondaryActions when given an empty array', () => {
        const primary = { label: 'Undo', isValid: () => true, execute: vi.fn() };
        notifyUser('Action available', 'info', primary, []);

        expect(emit).toHaveBeenCalledWith('ui.notify', { message: 'Action available', level: 'info', action: primary });
        expect(Object.hasOwn(emit.mock.calls[0]![1], 'secondaryActions')).toBe(false);
    });
});
