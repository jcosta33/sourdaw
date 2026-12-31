import { act, fireEvent, render, screen } from '@testing-library/react';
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

/** Reports a new size the way the browser does: only to whoever observes the element that changed. */
const resize = (selector: string): void => {
    act(() => {
        for (const watch of sizeWatches) {
            if (watch.target.matches(selector)) {
                watch.report();
            }
        }
    });
};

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
        sizeWatches.length = 0;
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

    it('takes the layer above the questions, and gives up its shift, only while a dialog is open', async () => {
        const shift = 'min-[680px]:[body:has([data-bottom-right-window])_&]:right-[338px]';
        const view = render(<ToastOverDialog open={false} />);
        const toast = notifyFailure();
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

    it('lifts a card already shown when a dialog opens under it', async () => {
        const view = render(<ToastOverDialog open={false} />);
        const toast = notifyFailure();
        expect(toast.style.bottom).toBe('');

        view.rerender(<ToastOverDialog open />);
        await settle();

        expect(toast.style.bottom).toBe('136px');
    });

    it('leaves the card in its place over a dialog that marks no foot', async () => {
        render(<ToastOverDialog open markedFoot={false} />);
        await settle();

        expect(notifyFailure().style.bottom).toBe('');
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

    it.each([
        { changed: 'card', selector: '[data-notice-toast]' },
        { changed: 'dialog', selector: '[data-slot="dialog-content"]' },
    ])('follows the foot when the $changed changes size', async ({ selector }) => {
        render(<ToastOverDialog open />);
        await settle();
        const toast = notifyFailure();

        boxes.foot = new DOMRect(152, 600, 720, 92);
        resize(selector);

        expect(toast.style.bottom).toBe('176px');
    });

    it('follows a foot that scrolls with a part of the dialog', async () => {
        render(<ToastOverDialog open />);
        await settle();
        const toast = notifyFailure();

        boxes.foot = new DOMRect(152, 600, 720, 92);
        fireEvent.scroll(screen.getByRole('button', { name: 'Export' }));

        expect(toast.style.bottom).toBe('176px');
    });
});
