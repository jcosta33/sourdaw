import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { clearNotifications, notificationStore, receiveNotification } from '#/infra/dialogService/notificationStore';
import { createEventBus } from '#/infra/events/createEventBus';
import { logger } from '#/infra/logger/appLogger';
import { clearUndoHistory, pushUndoEntry, undo } from '#/modules/Command/useCases';
import {
    setNotificationEventBus,
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';

import { handleKeydown, type KeyDescriptor } from '../handleKeydown';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

function descriptor(overrides: Partial<KeyDescriptor> & { key: string }): KeyDescriptor {
    return { mod: false, shift: false, alt: false, repeat: false, keyTarget: 'workspace', ...overrides };
}

describe('handleKeydown undo/redo failure notification integration', () => {
    const commandEventBus = { emit: vi.fn(async () => undefined) };
    let notificationBus = createEventBus<NotificationEvents>();
    let unsubscribeNotification: () => void = () => undefined;
    let loggerErrorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        injectDependencies(handleKeydown, { eventBus: commandEventBus });
        fillActionDispatchRegisteredPorts();
        clearNotifications();
        clearUndoHistory();
        notificationBus = createEventBus<NotificationEvents>();
        setNotificationEventBus(notificationBus);
        unsubscribeNotification = notificationBus.on('ui.notify', receiveNotification);
        loggerErrorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    });

    afterEach(async () => {
        await notificationBus.waitForIdle();
        unsubscribeNotification();
        clearNotifications();
        clearUndoHistory();
        vi.restoreAllMocks();
        Container.clear();
    });

    it('notifies and logs once on Mod+Z failure and ignores held-key repeats', async () => {
        const failure = new Error('shortcut undo failed');
        const undoCallback = vi.fn(() => {
            throw failure;
        });
        pushUndoEntry('Broken edit', undoCallback, () => undefined);

        expect(handleKeydown(descriptor({ key: 'z', mod: true }))).toBe(true);

        await vi.waitFor(() => {
            expect(notificationStore.value?.items).toHaveLength(1);
        });

        expect(notificationStore.value?.items[0]).toMatchObject({
            level: 'error',
            message: "Undo couldn't be applied. Check your project before continuing.",
        });
        expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
        const logged = loggerErrorSpy.mock.calls[0]?.[0];
        if (!(logged instanceof Error)) {
            throw new TypeError('Expected logger.error to receive an Error instance');
        }
        expect(logged.message).toBe('Undo failed');
        expect(logged.cause).toBe(failure);

        expect(handleKeydown(descriptor({ key: 'z', mod: true, repeat: true }))).toBe(true);
        expect(handleKeydown(descriptor({ key: 'z', mod: true, repeat: true }))).toBe(true);
        expect(undoCallback).toHaveBeenCalledTimes(1);

        // A fresh non-repeat press reaches the callback a second time, confirming neither repeat ran it.
        expect(handleKeydown(descriptor({ key: 'z', mod: true }))).toBe(true);
        await vi.waitFor(() => {
            expect(loggerErrorSpy).toHaveBeenCalledTimes(2);
        });
        expect(undoCallback).toHaveBeenCalledTimes(2);
        expect(notificationStore.value?.items).toHaveLength(1);
    });

    it('notifies and logs on Mod+Shift+Z redo failure', async () => {
        const failure = new Error('shortcut redo failed');
        pushUndoEntry(
            'Broken redo',
            () => undefined,
            () => {
                throw failure;
            }
        );
        await undo();

        expect(handleKeydown(descriptor({ key: 'z', mod: true, shift: true }))).toBe(true);

        await vi.waitFor(() => {
            expect(notificationStore.value?.items).toHaveLength(1);
        });

        expect(notificationStore.value?.items[0]).toMatchObject({
            level: 'error',
            message: "Redo couldn't be applied. Check your project before continuing.",
        });
        expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
        const logged = loggerErrorSpy.mock.calls[0]?.[0];
        if (!(logged instanceof Error)) {
            throw new TypeError('Expected logger.error to receive an Error instance');
        }
        expect(logged.message).toBe('Redo failed');
        expect(logged.cause).toBe(failure);
    });
});
