import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { TooltipProvider } from '#/components/ui/tooltip';
import { Container } from '#/infra/di/Container';
import { clearNotifications, notificationStore, receiveNotification } from '#/infra/dialogService/notificationStore';
import { createEventBus } from '#/infra/events/createEventBus';
import { logger } from '#/infra/logger/appLogger';
import { clearUndoHistory, pushUndoEntry, redo, undo } from '#/modules/Command/useCases';
import {
    setNotificationEventBus,
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';

import { UndoRedoButtons } from '../UndoRedoButtons';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

describe('UndoRedoButtons failure notification integration', () => {
    let notificationBus = createEventBus<NotificationEvents>();
    let unsubscribeNotification: () => void = () => undefined;
    let loggerErrorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        Container.clear();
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

    it('reports and logs a failing Undo click while raw undo() still rejects', async () => {
        const failure = new Error('undo callback exploded');
        pushUndoEntry(
            'Broken edit',
            () => {
                throw failure;
            },
            () => undefined
        );

        render(
            <TooltipProvider delayDuration={0}>
                <UndoRedoButtons canUndo canRedo={false} />
            </TooltipProvider>
        );

        fireEvent.click(screen.getByRole('button', { name: 'Undo' }));

        await waitFor(() => {
            expect(notificationStore.value?.items).toHaveLength(1);
        });

        expect(notificationStore.value?.items).toEqual([
            expect.objectContaining({
                level: 'error',
                message: "Undo couldn't be applied. Check your project before continuing.",
            }),
        ]);
        expect(notificationStore.value?.history).toEqual([
            expect.objectContaining({
                level: 'error',
                message: "Undo couldn't be applied. Check your project before continuing.",
            }),
        ]);
        expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
        const logged = loggerErrorSpy.mock.calls[0]?.[0];
        if (!(logged instanceof Error)) {
            throw new TypeError('Expected logger.error to receive an Error instance');
        }
        expect(logged.message).toBe('Undo failed');
        expect(logged.cause).toBe(failure);

        await expect(undo()).rejects.toBe(failure);
    });

    it('reports and logs a failing Redo click while raw redo() still rejects', async () => {
        const failure = new Error('redo callback exploded');
        pushUndoEntry(
            'Broken redo',
            () => undefined,
            () => {
                throw failure;
            }
        );
        await undo();

        render(
            <TooltipProvider delayDuration={0}>
                <UndoRedoButtons canUndo={false} canRedo />
            </TooltipProvider>
        );

        fireEvent.click(screen.getByRole('button', { name: 'Redo' }));

        await waitFor(() => {
            expect(notificationStore.value?.items).toHaveLength(1);
        });

        expect(notificationStore.value?.items).toEqual([
            expect.objectContaining({
                level: 'error',
                message: "Redo couldn't be applied. Check your project before continuing.",
            }),
        ]);
        expect(notificationStore.value?.history).toEqual([
            expect.objectContaining({
                level: 'error',
                message: "Redo couldn't be applied. Check your project before continuing.",
            }),
        ]);
        expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
        const logged = loggerErrorSpy.mock.calls[0]?.[0];
        if (!(logged instanceof Error)) {
            throw new TypeError('Expected logger.error to receive an Error instance');
        }
        expect(logged.message).toBe('Redo failed');
        expect(logged.cause).toBe(failure);

        await expect(redo()).rejects.toBe(failure);
    });

    it('deduplicates 5 rapid failing Undo clicks into one queued and history notice', async () => {
        const failure = new Error('repeated undo failure');
        pushUndoEntry(
            'Flaky edit',
            () => {
                throw failure;
            },
            () => undefined
        );

        render(
            <TooltipProvider delayDuration={0}>
                <UndoRedoButtons canUndo canRedo={false} />
            </TooltipProvider>
        );

        const undoButton = screen.getByRole('button', { name: 'Undo' });
        for (let index = 0; index < 5; index += 1) {
            fireEvent.click(undoButton);
        }

        await waitFor(() => {
            expect(loggerErrorSpy).toHaveBeenCalledTimes(5);
        });
        await notificationBus.waitForIdle();

        expect(notificationStore.value?.items).toHaveLength(1);
        expect(notificationStore.value?.history).toHaveLength(1);
        expect(notificationStore.value?.items[0]).toMatchObject({
            level: 'error',
            message: "Undo couldn't be applied. Check your project before continuing.",
        });
    });
});
