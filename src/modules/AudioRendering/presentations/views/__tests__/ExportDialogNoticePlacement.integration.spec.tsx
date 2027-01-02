import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { NotificationToast } from '#/infra/dialogService/NotificationToast';
import { onNotification } from '#/infra/dialogService/onNotification';
import { type NotifyPayload } from '#/utils/Notification/notificationEventBus';

import { ExportDialog } from '../ExportDialog';

const exportSettingsKey = 'sourdaw:export-settings';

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

const sizeWatches: { target: Element; report: () => void }[] = [];

class ReportingResizeObserver implements ResizeObserver {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(target: Element): void {
        sizeWatches.push({ target, report: () => this.callback([], this) });
    }
    unobserve(): void {}
    disconnect(): void {}
}

const resize = (selector: string): void => {
    act(() => {
        for (const watch of sizeWatches) {
            if (watch.target.matches(selector)) {
                watch.report();
            }
        }
    });
};

const viewport = { width: 1280, height: 720 };

const readElementBox = (element: Element): DOMRect => {
    if (element.matches('[data-notice-toast]')) {
        if (element instanceof HTMLElement && element.style.top === '12px') {
            return new DOMRect(320, 12, 640, 48);
        }
        return new DOMRect(948, 622, 320, 60);
    }
    if (element.matches('[data-slot="dialog-content"]')) {
        const left = Math.round((viewport.width - 860) / 2);
        if (element instanceof HTMLElement && element.hasAttribute('data-notice-top-clearance')) {
            const clearance = Number.parseFloat(element.style.getPropertyValue('--notice-top-clearance'));
            const maxHeight = viewport.height - clearance - 16;
            return new DOMRect(left, clearance, 860, Math.min(688, maxHeight));
        }
        const top = Math.round((viewport.height - 688) / 2);
        return new DOMRect(left, top, 860, 688);
    }
    return new DOMRect();
};

const emitWarning = (message: string): void => {
    const handler = notifyHandlerRef.current;
    if (!handler) {
        throw new Error('Notification handler was not registered');
    }
    act(() => {
        handler({ message, level: 'warning' });
    });
};

const settle = async (): Promise<void> => {
    await act(async () => {});
};

describe('ExportDialog notice placement integration', () => {
    beforeEach(() => {
        fillAudioEngineToken();
        localStorage.removeItem(exportSettingsKey);
        injectDependencies(onNotification, { eventBus: mockEventBus });
        sizeWatches.length = 0;
        viewport.width = 1280;
        viewport.height = 720;
        vi.stubGlobal('showSaveFilePicker', vi.fn());
        vi.stubGlobal('ResizeObserver', ReportingResizeObserver);
        vi.spyOn(window, 'innerWidth', 'get').mockImplementation(() => viewport.width);
        vi.spyOn(window, 'innerHeight', 'get').mockImplementation(() => viewport.height);
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            return readElementBox(this);
        });
    });

    afterEach(() => {
        localStorage.removeItem(exportSettingsKey);
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('top-docks a ceiling-limited export warning clear of body controls and footer at 1280x720', async () => {
        const view = render(
            <>
                <NotificationToast />
                <ExportDialog open={false} onClose={() => {}} />
            </>
        );
        emitWarning('True peak ceiling limited output gain by 2.4 dB');
        const toast = screen.getByTestId('notification-toast');
        expect(toast.style.top).toBe('');

        view.rerender(
            <>
                <NotificationToast />
                <ExportDialog open onClose={() => {}} />
            </>
        );
        await settle();

        // Simulate the browser ResizeObserver reporting the re-wrapped 640x48 docked card.
        resize('[data-notice-toast]');

        const dialog = screen.getByRole('dialog', { name: 'Export audio' });
        const dockedHeight = 48;
        const expectedClearance = 12 + dockedHeight + 8;

        expect(toast.style.top).toBe('12px');
        expect(toast.style.opacity).not.toBe('0');
        expect(toast.style.pointerEvents).not.toBe('none');
        expect(dialog).toHaveAttribute('data-notice-top-clearance', '');
        expect(dialog.style.getPropertyValue('--notice-top-clearance')).toBe(`${expectedClearance}px`);

        const noticeRect = toast.getBoundingClientRect();
        const dialogRect = dialog.getBoundingClientRect();
        expect(noticeRect.bottom).toBeLessThanOrEqual(dialogRect.top - 8);
        expect(dialogRect.top).toBe(expectedClearance);

        const loudnessGroup = screen.getByRole('radiogroup', { name: 'Loudness' });
        const targetLoudnessRadio = within(loudnessGroup).getByRole('radio', { name: '−14 LUFS' });
        const cancelButton = screen.getByTestId('export-cancel');
        const exportButton = screen.getByTestId('export-start');

        expect(targetLoudnessRadio).toBeVisible();
        expect(targetLoudnessRadio).toBeEnabled();
        expect(cancelButton).toBeVisible();
        expect(cancelButton).toBeEnabled();
        expect(exportButton).toBeVisible();
        expect(exportButton).toBeEnabled();

        // Clicking a body control works while the warning remains visible and readable.
        fireEvent.click(targetLoudnessRadio);
        expect(targetLoudnessRadio).toBeChecked();
        expect(toast).toBeVisible();
        expect(toast).toHaveTextContent('True peak ceiling limited output gain by 2.4 dB');

        // Dismissing the warning removes top clearance while keeping the dialog and footer operable.
        fireEvent.click(within(toast).getByRole('button', { name: 'Dismiss notification' }));
        expect(screen.queryByTestId('notification-toast')).not.toBeInTheDocument();
        expect(dialog).not.toHaveAttribute('data-notice-top-clearance');
        expect(dialog.style.getPropertyValue('--notice-top-clearance')).toBe('');
        expect(cancelButton).toBeEnabled();
        expect(exportButton).toBeEnabled();
    });

    it('keeps a warning beside Export Audio at 1600x900 with no top clearance on the dialog', async () => {
        viewport.width = 1600;
        viewport.height = 900;

        render(
            <>
                <NotificationToast />
                <ExportDialog open onClose={() => {}} />
            </>
        );
        await settle();
        emitWarning('True peak ceiling limited output gain by 2.4 dB');

        const toast = screen.getByTestId('notification-toast');
        const dialog = screen.getByRole('dialog', { name: 'Export audio' });

        expect(toast).toBeVisible();
        expect(toast.style.top).toBe('');
        expect(toast.style.left).toBe('');
        expect(dialog).not.toHaveAttribute('data-notice-top-clearance');
        expect(dialog.style.getPropertyValue('--notice-top-clearance')).toBe('');
    });
});
