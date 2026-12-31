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
const boxes = {
    card: new DOMRect(),
    dialog: new DOMRect(),
    foot: new DOMRect(),
    control: new DOMRect(),
    scroller: new DOMRect(),
};

const readBox = (element: Element): DOMRect => {
    if (element.matches('[data-testid="scroller"] > *')) {
        return boxes.control;
    }
    if (element.matches('[data-testid="scroller"]')) {
        return boxes.scroller;
    }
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

const ToastOverForm = ({ overflowY }: { overflowY: 'auto' | 'visible' }) => (
    <>
        <NotificationToast />
        <Dialog open>
            <DialogContent aria-describedby={undefined}>
                <DialogTitle>Export</DialogTitle>
                <div data-testid="scroller" style={{ overflowY }}>
                    <input aria-label="File name" />
                    <button type="button" role="checkbox" aria-checked={false}>
                        Normalise
                    </button>
                    <button type="button">WAV</button>
                    <div role="tabpanel" aria-label="Format" tabIndex={0} />
                </div>
                <DialogFooter>
                    <button type="button">Export</button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    </>
);

/** A dialog whose one control is its last, with no foot and nothing that scrolls. */
const ToastOverLastControl = () => (
    <>
        <NotificationToast />
        <Dialog open>
            <DialogContent aria-describedby={undefined} showCloseButton={false}>
                <DialogTitle>Export</DialogTitle>
                <div data-testid="scroller">
                    <input aria-label="File name" />
                </div>
            </DialogContent>
        </Dialog>
    </>
);

/** jsdom scrolls nothing, so the scroll is stood in for: a control rises by what its box is scrolled. */
const standInForScrolling = (): { scrolled: () => number } => {
    let scrolled = 0;
    Object.defineProperty(screen.getByTestId('scroller'), 'scrollTop', {
        configurable: true,
        get: () => scrolled,
        set: (next: number) => {
            const { x, y, width, height } = boxes.control;
            boxes.control = new DOMRect(x, y - (next - scrolled), width, height);
            scrolled = next;
        },
    });
    return { scrolled: () => scrolled };
};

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
        // Under the lifted card, which stands from 572 to 632.
        boxes.control = new DOMRect(700, 580, 160, 30);
        boxes.scroller = new DOMRect(152, 160, 720, 470);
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

    it('scrolls the focused field out from under the card', async () => {
        render(<ToastOverForm overflowY="auto" />);
        await settle();
        const scroll = standInForScrolling();
        expect(screen.getByRole('textbox', { name: 'File name' })).toHaveFocus();

        const toast = notifyFailure();

        // The field ends 8 above the card's top at 572.
        expect(scroll.scrolled()).toBe(46);
        expect(toast.style.opacity).toBe('');
        expect(toast.style.bottom).toBe('136px');
    });

    it.each([
        { role: 'checkbox', name: 'Normalise' },
        { role: 'button', name: 'WAV' },
    ])('scrolls a focused $role out from under the card', async ({ role, name }) => {
        render(<ToastOverForm overflowY="auto" />);
        await settle();
        const scroll = standInForScrolling();
        const control = screen.getByRole(role, { name });
        act(() => control.focus());

        notifyFailure();

        expect(control).toHaveFocus();
        expect(scroll.scrolled()).toBe(46);
    });

    it.each([
        { input: 'a wheel', send: (target: Element) => fireEvent.wheel(target, { deltaY: -46 }) },
        { input: 'a scrollbar press', send: (target: Element) => fireEvent.pointerDown(target) },
        { input: 'a PageUp press', send: (target: Element) => fireEvent.keyDown(target, { key: 'PageUp' }) },
    ])('leaves the scroll of $input where it was put, and gives way until the focus moves', async ({ send }) => {
        render(<ToastOverForm overflowY="auto" />);
        await settle();
        const scroll = standInForScrolling();
        const toast = notifyFailure();
        const scroller = screen.getByTestId('scroller');

        // The musician's scroll takes the focused field back under the card.
        send(scroller);
        scroller.scrollTop = 0;
        fireEvent.scroll(scroller);
        // A press ends before the focus moves on.
        fireEvent.mouseUp(scroller);

        expect(scroll.scrolled()).toBe(0);
        expect(toast.style.opacity).toBe('0');
        act(() => screen.getByRole('button', { name: 'WAV' }).focus());
        expect(scroll.scrolled()).toBe(46);
        expect(toast.style.opacity).toBe('');
    });

    it('moves nothing under a press that focuses a covered control, and scrolls again for the keyboard', async () => {
        render(<ToastOverForm overflowY="auto" />);
        await settle();
        const scroll = standInForScrolling();
        // The focus starts on the foot, clear of the card, so that nothing has been scrolled yet.
        act(() => screen.getByRole('button', { name: 'Export' }).focus());
        const toast = notifyFailure();
        const pressed = screen.getByRole('checkbox', { name: 'Normalise' });

        fireEvent.pointerDown(pressed);
        act(() => pressed.focus());

        expect(scroll.scrolled()).toBe(0);
        expect(toast.style.opacity).toBe('0');

        fireEvent.mouseUp(pressed);
        resize('[data-notice-toast]');

        expect(scroll.scrolled()).toBe(0);

        fireEvent.keyDown(pressed, { key: 'Tab' });
        act(() => screen.getByRole('button', { name: 'WAV' }).focus());

        expect(scroll.scrolled()).toBe(46);
        expect(toast.style.opacity).toBe('');
    });

    it('moves nothing under a tap, which moves the focus after its pointerup', async () => {
        render(<ToastOverForm overflowY="auto" />);
        await settle();
        const scroll = standInForScrolling();
        act(() => screen.getByRole('button', { name: 'Export' }).focus());
        const toast = notifyFailure();
        const tapped = screen.getByRole('checkbox', { name: 'Normalise' });

        fireEvent.pointerDown(tapped);
        fireEvent.pointerUp(tapped);
        act(() => tapped.focus());

        expect(scroll.scrolled()).toBe(0);
        expect(toast.style.opacity).toBe('0');
    });

    it('ends a press at its click, where no mouse release is sent', async () => {
        render(<ToastOverForm overflowY="auto" />);
        await settle();
        const scroll = standInForScrolling();
        act(() => screen.getByRole('button', { name: 'Export' }).focus());
        const toast = notifyFailure();

        fireEvent.pointerDown(screen.getByRole('button', { name: 'Export' }));
        fireEvent.click(screen.getByRole('button', { name: 'Export' }));
        act(() => screen.getByRole('button', { name: 'WAV' }).focus());

        expect(scroll.scrolled()).toBe(46);
        expect(toast.style.opacity).toBe('');
    });

    it('still scrolls the focused control clear after a keystroke that scrolled nothing of theirs', async () => {
        render(<ToastOverForm overflowY="auto" />);
        await settle();
        const scroll = standInForScrolling();
        const toast = notifyFailure();
        /** The card grows upward from where it rests, as it does for a longer notice. */
        const grow = (height: number): void => {
            boxes.card = new DOMRect(692, 730 - height, 320, height);
            resize('[data-notice-toast]');
        };

        fireEvent.keyDown(screen.getByRole('textbox', { name: 'File name' }), { key: 'a' });
        // Something that does not hold the field scrolls on its own.
        fireEvent.scroll(screen.getByRole('button', { name: 'Export' }));
        grow(80);
        expect(scroll.scrolled()).toBe(66);

        // The scroll made for the card reports itself, and is not taken for theirs.
        fireEvent.scroll(screen.getByTestId('scroller'));
        grow(100);

        expect(scroll.scrolled()).toBe(86);
        expect(toast.style.opacity).toBe('');
    });

    it('keeps a card that gives way in the Tab order, and shows it when the focus arrives', async () => {
        // Under the card at rest, which stands from 670 to 730, in a dialog with nothing that scrolls.
        boxes.control = new DOMRect(700, 690, 160, 30);
        render(<ToastOverLastControl />);
        await settle();
        const toast = notifyFailure();
        expect(toast.style.opacity).toBe('0');
        expect(toast.style.pointerEvents).toBe('none');

        fireEvent.keyDown(screen.getByRole('textbox', { name: 'File name' }), { key: 'Tab' });

        expect(within(toast).getByRole('button', { name: 'Dismiss notification' })).toHaveFocus();
        expect(toast.style.opacity).toBe('');
        expect(toast.style.pointerEvents).toBe('');
    });

    it('leaves the card shown, and scrolls nothing, for a focused tab panel under it', async () => {
        render(<ToastOverForm overflowY="auto" />);
        await settle();
        const scroll = standInForScrolling();
        act(() => screen.getByRole('tabpanel', { name: 'Format' }).focus());

        const toast = notifyFailure();

        expect(screen.getByRole('tabpanel', { name: 'Format' })).toHaveFocus();
        expect(toast.style.opacity).toBe('');
        expect(scroll.scrolled()).toBe(0);
    });

    it.each([
        { why: 'nothing around the field scrolls', overflowY: 'visible' as const, scrollerTop: 160 },
        { why: 'the field is near the top of what scrolls', overflowY: 'auto' as const, scrollerTop: 570 },
    ])('gives way to the focused field when $why, and comes back after it', async ({ overflowY, scrollerTop }) => {
        boxes.scroller = new DOMRect(152, scrollerTop, 720, 470);
        render(<ToastOverForm overflowY={overflowY} />);
        await settle();
        standInForScrolling();

        const toast = notifyFailure();

        expect(toast.style.opacity).toBe('0');
        expect(screen.getByRole('alert', { hidden: true })).toHaveTextContent('Export failed');
        expect(boxes.control.top).toBeGreaterThanOrEqual(scrollerTop);
        act(() => screen.getByRole('button', { name: 'Export' }).focus());
        expect(toast.style.opacity).toBe('');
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
