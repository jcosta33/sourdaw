import { act, render, screen } from '@testing-library/react';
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

const resizeReports: (() => void)[] = [];

class ReportingResizeObserver implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) {
        resizeReports.push(() => callback([], this));
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
}

/** In a window 1024 by 768: the card at rest in the corner, over the foot of a dialog in the middle. */
const boxes = { card: new DOMRect(), dialog: new DOMRect(), foot: new DOMRect() };

const readBox = (element: Element): DOMRect => {
    if (element.matches('[data-notice-toast]')) {
        return boxes.card;
    }
    if (element.matches('[data-slot="dialog-content"]')) {
        return boxes.dialog;
    }
    if (element.matches('[data-slot="dialog-footer"]')) {
        return boxes.foot;
    }
    return new DOMRect();
};

const ToastOverDialog = ({ open, markedFoot = true }: { open: boolean; markedFoot?: boolean }) => (
    <>
        <NotificationToast />
        <Dialog open={open}>
            <DialogContent aria-describedby={undefined}>
                <DialogTitle>Export</DialogTitle>
                {markedFoot ? (
                    <DialogFooter>
                        <button type="button">Export</button>
                    </DialogFooter>
                ) : null}
            </DialogContent>
        </Dialog>
    </>
);

const settle = async (): Promise<void> => {
    await act(async () => {});
};

const notifyFailure = (): HTMLElement => {
    act(() => {
        notifyHandlerRef.current!({ message: 'Export failed', level: 'error' });
    });
    return screen.getByTestId('notification-toast');
};

describe('NotificationToast over the foot of a dialog', () => {
    beforeEach(() => {
        injectDependencies(onNotification, { eventBus: mockEventBus });
        resizeReports.length = 0;
        vi.stubGlobal('ResizeObserver', ReportingResizeObserver);
        boxes.card = new DOMRect(692, 670, 320, 60);
        boxes.dialog = new DOMRect(152, 100, 720, 592);
        boxes.foot = new DOMRect(152, 640, 720, 52);
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            return readBox(this);
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('stands the card above the marked foot, and back in its place once the dialog closes', async () => {
        const view = render(<ToastOverDialog open />);
        await settle();

        const toast = notifyFailure();

        expect(toast.style.bottom).toBe('136px');
        expect(toast.style.maxHeight).toContain('100dvh');
        expect(toast.style.maxHeight).toContain('148px');
        view.rerender(<ToastOverDialog open={false} />);
        await settle();
        expect(toast.style.bottom).toBe('');
        expect(toast.style.maxHeight).toBe('');
    });

    it('lifts a card already shown when a dialog opens under it', async () => {
        const view = render(<ToastOverDialog open={false} />);
        const toast = notifyFailure();
        expect(toast.style.bottom).toBe('');

        view.rerender(<ToastOverDialog open />);
        await settle();

        expect(toast.style.bottom).toBe('136px');
    });

    it('keeps the card above the bottom 64px of a dialog that marks no foot', async () => {
        render(<ToastOverDialog open markedFoot={false} />);
        await settle();

        expect(notifyFailure().style.bottom).toBe('148px');
    });

    it('returns the card to its place when the window leaves it room beside the dialog', async () => {
        render(<ToastOverDialog open />);
        await settle();
        const toast = notifyFailure();

        boxes.foot = new DOMRect(0, 640, 680, 52);
        act(() => {
            window.dispatchEvent(new Event('resize'));
        });

        expect(toast.style.bottom).toBe('');
    });

    it('follows the foot when the card or the dialog changes size', async () => {
        render(<ToastOverDialog open />);
        await settle();
        const toast = notifyFailure();

        boxes.foot = new DOMRect(152, 600, 720, 92);
        act(() => {
            for (const report of resizeReports) {
                report();
            }
        });

        expect(toast.style.bottom).toBe('176px');
    });
});
