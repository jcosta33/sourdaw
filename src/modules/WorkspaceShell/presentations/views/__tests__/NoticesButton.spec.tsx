import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { NotificationToast } from '#/infra/dialogService/NotificationToast';
import { onNotification } from '#/infra/dialogService/onNotification';
import { type NotifyPayload } from '#/utils/Notification/notificationEventBus';

import { StatusBar } from '../StatusBar';

// The footer's figures come from the running engine, which this render has none of.
vi.mock('#/modules/WorkspaceShell/presentations/hooks/useStatusBarMetrics', () => ({
    useStatusBarMetrics: () => {},
}));
vi.mock('#/modules/WorkspaceShell/presentations/hooks/useMasterLevel', () => ({
    useMasterLevel: () => {},
}));

const notifyHandlerRef: { current: null | ((payload: NotifyPayload) => void) } = { current: null };

const mockEventBus = {
    on: (event: string, handler: (payload: NotifyPayload) => void) => {
        if (event === 'ui.notify') {
            notifyHandlerRef.current = handler;
        }
        return () => {};
    },
    emit: vi.fn(),
};

const statusBar = (): HTMLElement => screen.getByRole('contentinfo', { name: 'Application status' });

describe('StatusBar notices entry', () => {
    beforeEach(() => {
        injectDependencies(onNotification, { eventBus: mockEventBus });
    });

    it('appears with the first notice, counts the new ones and reads "Notices" once opened', () => {
        render(
            <TooltipProvider delayDuration={0}>
                <StatusBar />
                <NotificationToast />
            </TooltipProvider>
        );
        expect(within(statusBar()).queryByRole('button', { name: /notice/i })).not.toBeInTheDocument();

        act(() => {
            notifyHandlerRef.current!({ message: 'Exported', level: 'success' });
        });
        const entry = within(statusBar()).getByRole('button', { name: '1 new notice' });
        expect(entry).toHaveTextContent('1 new notice');

        fireEvent.click(entry);

        expect(entry).toHaveAccessibleName('Notices');
        expect(entry).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByRole('dialog', { name: 'Notices' })).toHaveTextContent('Exported');
    });
});
