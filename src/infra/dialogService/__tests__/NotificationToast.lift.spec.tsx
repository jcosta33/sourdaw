import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Dialog, DialogContent, DialogFooter, DialogTitle } from '#/components/ui/dialog';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type NotifyPayload } from '#/utils/Notification/notificationEventBus';

import { NotificationToast } from '../NotificationToast';
import { onNotification } from '../onNotification';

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

const boxes = {
    card: new DOMRect(),
    cardScrollHeight: 0,
    dialog: new DOMRect(),
    secondDialog: new DOMRect(),
};

const readBox = (element: Element): DOMRect => {
    if (element.matches('[data-notice-toast]')) {
        return boxes.card;
    }
    if (element.matches('[data-testid="second-dialog"]')) {
        return boxes.secondDialog;
    }
    if (element.matches('[data-slot="dialog-content"]')) {
        return boxes.dialog;
    }
    return new DOMRect();
};

const ToastOverDialog = ({ open, secondOpen = false }: { open: boolean; secondOpen?: boolean }) => (
    <>
        <NotificationToast />
        <Dialog open={open}>
            <DialogContent aria-describedby={undefined} data-testid="primary-dialog" showCloseButton={false}>
                <DialogTitle>Export audio</DialogTitle>
                <div>
                    <input aria-label="File name" />
                </div>
                <DialogFooter>
                    <button type="button">Cancel</button>
                    <button type="button">Export</button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
        <Dialog open={secondOpen}>
            <DialogContent aria-describedby={undefined} data-testid="second-dialog" showCloseButton={false}>
                <DialogTitle>Confirm</DialogTitle>
                <DialogFooter>
                    <button type="button">OK</button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    </>
);

const settle = async (): Promise<void> => {
    await act(async () => {});
};

const emitNotice = (
    message = 'Export completed with warnings',
    level: NotifyPayload['level'] = 'warning'
): HTMLElement => {
    const handler = notifyHandlerRef.current;
    if (!handler) {
        throw new Error('Notification handler was not registered');
    }
    act(() => {
        handler({ message, level });
    });
    return screen.getByTestId('notification-toast');
};

const getPrimaryDialog = (): HTMLElement => screen.getByTestId('primary-dialog');

describe('NotificationToast placement over modal dialogs', () => {
    beforeEach(() => {
        injectDependencies(onNotification, { eventBus: mockEventBus });
        sizeWatches.length = 0;
        viewport.width = 1280;
        viewport.height = 720;
        boxes.card = new DOMRect(948, 622, 320, 60);
        boxes.cardScrollHeight = 0;
        boxes.dialog = new DOMRect(210, 16, 860, 688);
        boxes.secondDialog = new DOMRect(450, 260, 380, 200);
        vi.stubGlobal('ResizeObserver', ReportingResizeObserver);
        vi.spyOn(window, 'innerWidth', 'get').mockImplementation(() => viewport.width);
        vi.spyOn(window, 'innerHeight', 'get').mockImplementation(() => viewport.height);
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            return readBox(this);
        });
        vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
            return this.matches('[data-notice-toast]') ? boxes.cardScrollHeight : 0;
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('leaves default style and sets no top clearance when the right gutter fits', async () => {
        boxes.dialog = new DOMRect(450, 260, 380, 200);
        render(<ToastOverDialog open />);
        await settle();

        const toast = emitNotice();

        expect(toast.style.top).toBe('');
        expect(toast.style.left).toBe('');
        expect(toast.style.bottom).toBe('');
        expect(toast.style.width).toBe('');
        expect(getPrimaryDialog()).not.toHaveAttribute('data-notice-top-clearance');
    });

    it('takes the layer above dialogs and drops the bottom-right-window shift only while a dialog is open', async () => {
        const shift = 'min-[680px]:[body:has([data-bottom-right-window])_&]:right-[338px]';
        const view = render(<ToastOverDialog open={false} />);
        const toast = emitNotice('Export failed', 'error');
        expect(toast).toHaveClass('z-[10000]', shift);
        expect(toast).not.toHaveClass('z-[10001]');

        view.rerender(<ToastOverDialog open />);
        await settle();
        expect(toast).toHaveClass('z-[10001]');
        expect(toast).not.toHaveClass('z-[10000]');
        expect(toast).not.toHaveClass(shift);

        view.rerender(<ToastOverDialog open={false} />);
        await settle();
        expect(toast).toHaveClass('z-[10000]', shift);
        expect(toast).not.toHaveClass('z-[10001]');
    });

    it('moves to the left gutter with no clearance when only the left side fits', async () => {
        boxes.dialog = new DOMRect(400, 100, 800, 500);
        render(<ToastOverDialog open />);
        await settle();

        const toast = emitNotice();

        expect(toast.style.left).toBe('12px');
        expect(toast.style.right).toBe('auto');
        expect(toast.style.top).toBe('');
        expect(getPrimaryDialog()).not.toHaveAttribute('data-notice-top-clearance');
    });

    it('keeps resting placement with no clearance when neither side fits and vertical space clears the dialog', async () => {
        viewport.width = 1024;
        viewport.height = 768;
        boxes.dialog = new DOMRect(200, 180, 624, 280);
        render(<ToastOverDialog open />);
        await settle();

        const toast = emitNotice();

        expect(toast.style.top).toBe('');
        expect(toast.style.left).toBe('');
        expect(toast.style.bottom).toBe('');
        expect(getPrimaryDialog()).not.toHaveAttribute('data-notice-top-clearance');
    });

    it('top-docks when a notice arrives over an open wide dialog, without hiding or disabling pointer events', async () => {
        render(<ToastOverDialog open />);
        await settle();

        const toast = emitNotice();
        const dialog = getPrimaryDialog();

        expect(toast.style.top).toBe('12px');
        expect(toast.style.bottom).toBe('auto');
        expect(toast.style.left).toBe('50%');
        expect(toast.style.right).toBe('auto');
        expect(toast.style.transform).toBe('translateX(-50%)');
        expect(toast.style.width).toBe('min(640px, -24px + 100vw)');
        expect(toast.style.maxWidth).toBe('none');
        expect(toast.style.maxHeight).toBe('180px');
        expect(toast.style.opacity).not.toBe('0');
        expect(toast.style.pointerEvents).not.toBe('none');

        expect(dialog).toHaveAttribute('data-notice-top-clearance', '');
        const clearance = Number.parseFloat(dialog.style.getPropertyValue('--notice-top-clearance'));
        expect(clearance).toBe(80);
        expect(12 + boxes.card.height).toBeLessThan(clearance);
    });

    it('top-docks when a wide dialog opens under an existing notice', async () => {
        const view = render(<ToastOverDialog open={false} />);
        const toast = emitNotice();
        expect(toast.style.top).toBe('');

        view.rerender(<ToastOverDialog open />);
        await settle();

        const dialog = getPrimaryDialog();
        expect(toast.style.top).toBe('12px');
        expect(dialog).toHaveAttribute('data-notice-top-clearance', '');
        expect(dialog.style.getPropertyValue('--notice-top-clearance')).toBe('80px');
    });

    it('clamps oversized or enlarged-text cards to maxHeight while keeping dismiss accessible', async () => {
        boxes.card = new DOMRect(320, 12, 640, 180);
        boxes.cardScrollHeight = 400;
        render(<ToastOverDialog open />);
        await settle();

        const toast = emitNotice();
        const dialog = getPrimaryDialog();
        const dismiss = within(toast).getByRole('button', { name: 'Dismiss notification' });

        expect(toast.style.maxHeight).toBe('180px');
        expect(dialog.style.getPropertyValue('--notice-top-clearance')).toBe('200px');
        expect(dismiss).toBeVisible();
        expect(dismiss).toBeEnabled();
    });

    it('cleans up clearance when the dialog closes, when the notice is dismissed, and when resized wider', async () => {
        const view = render(<ToastOverDialog open />);
        await settle();
        const toast = emitNotice();
        const dialog = getPrimaryDialog();
        expect(dialog).toHaveAttribute('data-notice-top-clearance', '');

        // Resizing wider to side-right clears the inset.
        viewport.width = 1600;
        boxes.dialog = new DOMRect(370, 106, 860, 688);
        act(() => {
            window.dispatchEvent(new Event('resize'));
        });
        expect(toast.style.top).toBe('');
        expect(dialog).not.toHaveAttribute('data-notice-top-clearance');
        expect(dialog.style.getPropertyValue('--notice-top-clearance')).toBe('');

        // Resizing back to 1280x720 re-docks and restores clearance.
        viewport.width = 1280;
        boxes.dialog = new DOMRect(210, 16, 860, 688);
        act(() => {
            window.dispatchEvent(new Event('resize'));
        });
        expect(dialog).toHaveAttribute('data-notice-top-clearance', '');

        // Dismissing the notice clears the inset on the still-open dialog.
        fireEvent.click(within(toast).getByRole('button', { name: 'Dismiss notification' }));
        expect(screen.queryByTestId('notification-toast')).not.toBeInTheDocument();
        expect(dialog).not.toHaveAttribute('data-notice-top-clearance');
        expect(dialog.style.getPropertyValue('--notice-top-clearance')).toBe('');

        // Closing the dialog while docked clears the inset too.
        const reopenedToast = emitNotice();
        expect(dialog).toHaveAttribute('data-notice-top-clearance', '');
        view.rerender(<ToastOverDialog open={false} />);
        await settle();
        expect(dialog).not.toHaveAttribute('data-notice-top-clearance');
        expect(dialog.style.getPropertyValue('--notice-top-clearance')).toBe('');
        expect(reopenedToast.style.top).toBe('');
        expect(reopenedToast.style.width).toBe('');
        expect(reopenedToast.style.maxHeight).toBe('');
    });

    it('clears the previous dialog inset when a narrower dialog opens on top', async () => {
        const view = render(<ToastOverDialog open />);
        await settle();
        emitNotice();
        const primary = getPrimaryDialog();
        expect(primary).toHaveAttribute('data-notice-top-clearance', '');

        view.rerender(<ToastOverDialog open secondOpen />);
        await settle();

        const secondary = screen.getByTestId('second-dialog');
        expect(primary).not.toHaveAttribute('data-notice-top-clearance');
        expect(primary.style.getPropertyValue('--notice-top-clearance')).toBe('');
        expect(secondary).not.toHaveAttribute('data-notice-top-clearance');
    });

    it('re-measures on dialog resize, card resize, and card text mutation', async () => {
        render(<ToastOverDialog open />);
        await settle();
        const toast = emitNotice('Initial short warning');
        const dialog = getPrimaryDialog();
        expect(dialog.style.getPropertyValue('--notice-top-clearance')).toBe('80px');

        // Card resize updates topClearance.
        boxes.card = new DOMRect(320, 12, 640, 96);
        resize('[data-notice-toast]');
        expect(dialog.style.getPropertyValue('--notice-top-clearance')).toBe('116px');

        // Dialog resize to narrower clears top-dock to side-right.
        boxes.dialog = new DOMRect(450, 260, 380, 200);
        resize('[data-slot="dialog-content"]');
        expect(toast.style.top).toBe('');
        expect(dialog).not.toHaveAttribute('data-notice-top-clearance');

        // Dialog resize back to wide and card text mutation updates clearance.
        boxes.dialog = new DOMRect(210, 16, 860, 688);
        resize('[data-slot="dialog-content"]');
        expect(dialog.style.getPropertyValue('--notice-top-clearance')).toBe('116px');

        boxes.card = new DOMRect(320, 12, 640, 72);
        emitNotice('Critical export error', 'error');
        await settle();
        expect(toast).toHaveTextContent('Critical export error');
        expect(dialog.style.getPropertyValue('--notice-top-clearance')).toBe('92px');
    });

    it('stays top-docked when card shrinks on same dialog, yet evaluates rest fresh when dialog is replaced', async () => {
        viewport.width = 1024;
        viewport.height = 768;
        boxes.dialog = new DOMRect(200, 180, 624, 520);
        const view = render(<ToastOverDialog open />);
        await settle();
        const toast = emitNotice();
        expect(toast.style.top).toBe('12px');

        // Same dialog shrinks vertically so resting would now clear; card stays top-docked to prevent wrap bounce.
        boxes.dialog = new DOMRect(200, 180, 624, 280);
        boxes.card = new DOMRect(320, 12, 640, 48);
        resize('[data-slot="dialog-content"]');
        expect(toast.style.top).toBe('12px');
        expect(getPrimaryDialog().style.getPropertyValue('--notice-top-clearance')).toBe('68px');

        // Opening a replacement dialog on top evaluates rest fresh.
        boxes.secondDialog = new DOMRect(200, 180, 624, 280);
        view.rerender(<ToastOverDialog open secondOpen />);
        await settle();
        expect(toast.style.top).toBe('');
        expect(getPrimaryDialog()).not.toHaveAttribute('data-notice-top-clearance');
        expect(screen.getByTestId('second-dialog')).not.toHaveAttribute('data-notice-top-clearance');
    });

    it('stays reachable via Tab from the dialog and dismisses only the notice on Escape', async () => {
        render(<ToastOverDialog open />);
        await settle();
        const toast = emitNotice();
        const exportButton = screen.getByRole('button', { name: 'Export' });
        act(() => exportButton.focus());

        fireEvent.keyDown(exportButton, { key: 'Tab' });
        const dismiss = within(toast).getByRole('button', { name: 'Dismiss notification' });
        expect(dismiss).toHaveFocus();

        fireEvent.keyDown(dismiss, { key: 'Escape' });
        expect(screen.queryByTestId('notification-toast')).not.toBeInTheDocument();
        expect(getPrimaryDialog()).toBeInTheDocument();
    });
});
