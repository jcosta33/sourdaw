import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Dialog, DialogContent, DialogTitle } from '#/components/ui/dialog';
import { TooltipProvider } from '#/components/ui/tooltip';

import { DawInfoTip } from '../DawInfoTip';

// The shared setup stubs the tooltip out; these cases observe the real one.
vi.unmock('#/components/ui/tooltip');

const FACT = 'Lossy, smaller files.';
/** Longer than any case runs, so a tip that opens was not opened by hover. */
const NEVER_BY_HOVER = 60_000;

const tip = <DawInfoTip about="Ogg">{FACT}</DawInfoTip>;
const icon = () => screen.getByRole('button', { name: 'About Ogg' });
const shown = () => screen.queryByRole('tooltip');

function renderTip(ui = tip, delayDuration = NEVER_BY_HOVER) {
    return render(<TooltipProvider delayDuration={delayDuration}>{ui}</TooltipProvider>);
}

/** The layer that closes the tip on a press or Escape starts listening a task after it opens. */
const nextTask = () => act(() => vi.advanceTimersByTimeAsync(0));

/** The events of a mouse press, in order, from a browser that does not focus a clicked button. */
function press(target: HTMLElement): void {
    const mouse = { pointerType: 'mouse', pointerId: 1 };
    fireEvent.pointerMove(target, mouse);
    fireEvent.pointerDown(target, mouse);
    fireEvent.mouseDown(target);
    fireEvent.pointerUp(target, mouse);
    fireEvent.mouseUp(target);
    fireEvent.click(target, { detail: 1 });
}

/** The events of a tap, in order, from a browser that does not focus a tapped button. */
function tap(target: HTMLElement): void {
    const finger = { pointerType: 'touch', pointerId: 2 };
    fireEvent.pointerDown(target, finger);
    fireEvent.pointerUp(target, finger);
    fireEvent.pointerLeave(target, finger);
    fireEvent.mouseDown(target);
    fireEvent.mouseUp(target);
    fireEvent.click(target, { detail: 1 });
}

async function hover(target: HTMLElement): Promise<void> {
    fireEvent.pointerMove(target, { pointerType: 'mouse' });
    await screen.findByRole('tooltip');
}

/** The pointer leaves the icon and then moves far from both it and the tip. */
function moveAway(target: HTMLElement): void {
    fireEvent.pointerLeave(target, { pointerType: 'mouse', clientX: 500, clientY: 500 });
    fireEvent.pointerMove(document.body, { pointerType: 'mouse', clientX: 900, clientY: 10 });
}

function tabTo(target: HTMLElement): void {
    fireEvent.keyDown(document.body, { key: 'Tab' });
    act(() => target.focus());
}

describe('DawInfoTip', () => {
    // Fake timeouts that still pass with real time, so the queries' own waiting keeps working.
    beforeEach(() => {
        vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('is a plain button named for what it is about, with no tip until asked', () => {
        renderTip();

        expect(icon()).toHaveAttribute('type', 'button');
        expect(shown()).toBeNull();
        expect(icon()).not.toHaveAccessibleDescription();
    });

    it('opens on hover and closes when the pointer moves away', async () => {
        renderTip(tip, 0);

        await hover(icon());
        expect(shown()).toHaveTextContent(FACT);

        moveAway(icon());
        expect(shown()).toBeNull();
    });

    it('opens on keyboard focus and closes when focus moves on', () => {
        renderTip(
            <>
                {tip}
                <button type="button">Next</button>
            </>
        );

        const next = screen.getByRole('button', { name: 'Next' });
        tabTo(icon());
        expect(shown()).toHaveTextContent(FACT);
        expect(icon()).toHaveAccessibleDescription(FACT);

        act(() => next.focus());
        expect(shown()).toBeNull();

        press(icon());
        act(() => next.focus());
        expect(shown()).toBeNull();
    });

    it('opens on a mouse press, and stays open when the pointer moves away', () => {
        renderTip();

        press(icon());
        moveAway(icon());

        expect(shown()).toHaveTextContent(FACT);
        expect(icon()).toHaveAccessibleDescription(FACT);
    });

    it('takes focus on a press, so that moving focus on closes the tip', () => {
        renderTip(
            <>
                {tip}
                <button type="button">Next</button>
            </>
        );

        press(icon());
        expect(icon()).toHaveFocus();
        expect(shown()).toHaveTextContent(FACT);

        act(() => screen.getByRole('button', { name: 'Next' }).focus());
        expect(shown()).toBeNull();
    });

    it('has a 24px hit area round its 14px box, and a focus outline under forced colours', () => {
        renderTip();

        expect(icon()).toHaveClass('relative', 'size-3.5', 'before:absolute', 'before:-inset-[5px]');
        expect(icon()).toHaveClass('focus-visible:ring-ring', 'focus-visible:daw-forced-focus');
    });

    it('opens on a tap and stays open', async () => {
        renderTip();

        tap(icon());
        await nextTask();
        moveAway(icon());

        expect(shown()).toHaveTextContent(FACT);
    });

    it('closes on a second tap', async () => {
        renderTip();
        tap(icon());
        await nextTask();

        tap(icon());

        expect(shown()).toBeNull();
    });

    it('does not pin a showing hint on a right press', async () => {
        renderTip(tip, 0);
        await hover(icon());
        await nextTask();

        const rightButton = { pointerType: 'mouse', pointerId: 1, button: 2 };
        fireEvent.pointerDown(icon(), rightButton);
        // Only a main-button press holds the hint up, so the tooltip's own close goes through.
        expect(shown()).toBeNull();
        fireEvent.contextMenu(icon());
        fireEvent.pointerUp(icon(), rightButton);
        moveAway(icon());

        expect(shown()).toBeNull();
    });

    it('leaves nothing open after a press is dragged off and released elsewhere', async () => {
        renderTip(tip, 0);
        await hover(icon());
        await nextTask();

        fireEvent.pointerDown(icon(), { pointerType: 'mouse', pointerId: 1 });
        moveAway(icon());
        fireEvent.pointerUp(document.body, { pointerType: 'mouse', pointerId: 1 });

        expect(shown()).toBeNull();
    });

    it('keeps a tip that hover opened showing while it is pressed, and after', async () => {
        renderTip(tip, 0);
        await hover(icon());
        await nextTask();

        fireEvent.pointerDown(icon(), { pointerType: 'mouse', pointerId: 1 });
        expect(shown()).not.toBeNull();

        fireEvent.pointerUp(icon(), { pointerType: 'mouse', pointerId: 1 });
        fireEvent.click(icon(), { detail: 1 });
        moveAway(icon());
        expect(shown()).toHaveTextContent(FACT);
    });

    it('closes on a second press', async () => {
        renderTip();
        press(icon());
        await nextTask();

        press(icon());

        expect(shown()).toBeNull();
    });

    it('toggles on the click that Enter and Space send, and does not prevent the keys', () => {
        renderTip();
        tabTo(icon());
        fireEvent.click(icon());
        expect(shown()).not.toBeNull();

        expect(fireEvent.keyDown(icon(), { key: 'Enter' })).toBe(true);
        fireEvent.click(icon());
        expect(shown()).toBeNull();

        expect(fireEvent.keyDown(icon(), { key: ' ' })).toBe(true);
        fireEvent.click(icon());
        expect(shown()).toHaveTextContent(FACT);
    });

    it('closes on a press elsewhere that leaves focus where it is', async () => {
        renderTip(
            <>
                {tip}
                <p>Elsewhere</p>
            </>
        );
        press(icon());
        await nextTask();

        fireEvent.pointerDown(screen.getByText('Elsewhere'), { pointerType: 'mouse' });

        expect(shown()).toBeNull();
        expect(icon()).toHaveFocus();
    });

    it('closes on a press on a control that stops its own pointerdown', async () => {
        renderTip(
            <>
                {tip}
                <button type="button" onPointerDown={(event) => event.stopPropagation()}>
                    Fader
                </button>
            </>
        );
        press(icon());
        await nextTask();

        fireEvent.pointerDown(screen.getByRole('button', { name: 'Fader' }), { pointerType: 'mouse' });

        expect(shown()).toBeNull();
    });

    it('closes when a container of the icon scrolls, and not when something else does', async () => {
        renderTip(
            <>
                <div data-testid="container">{tip}</div>
                <div data-testid="other" />
            </>
        );
        press(icon());
        await nextTask();

        fireEvent.scroll(screen.getByTestId('other'));
        expect(shown()).toHaveTextContent(FACT);

        fireEvent.scroll(screen.getByTestId('container'));
        expect(shown()).toBeNull();
    });

    it('closes on Escape before the dialog it stands in does, keeping focus', async () => {
        const onOpenChange = vi.fn();
        renderTip(
            <Dialog open onOpenChange={onOpenChange}>
                <DialogContent aria-describedby={undefined}>
                    <DialogTitle>Export</DialogTitle>
                    <button type="button">First</button>
                    {tip}
                </DialogContent>
            </Dialog>
        );
        await nextTask();
        press(icon());
        await nextTask();

        fireEvent.keyDown(icon(), { key: 'Escape' });

        expect(shown()).toBeNull();
        expect(onOpenChange).not.toHaveBeenCalled();
        expect(icon()).toHaveFocus();

        fireEvent.keyDown(icon(), { key: 'Escape' });
        expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    it('does not choose the radio whose label it stands in', () => {
        renderTip(
            <label>
                <input type="radio" name="format" />
                Ogg format {tip}
            </label>
        );

        press(icon());
        expect(shown()).toHaveTextContent(FACT);
        expect(screen.getByRole('radio')).not.toBeChecked();

        fireEvent.click(screen.getByText('Ogg format', { exact: false }));
        expect(screen.getByRole('radio')).toBeChecked();
    });

    it('keeps a press on the icon or on the tip text from reaching a clickable row', () => {
        const chooseRow = vi.fn();
        renderTip(
            <div role="row" tabIndex={0} onClick={chooseRow} onKeyDown={() => {}}>
                {tip}
            </div>
        );

        press(icon());
        const text = screen.getByRole('tooltip');
        // A prevented pointer press leaves focus on the icon, whose blur would close the tip.
        expect(fireEvent.pointerDown(text, { pointerType: 'mouse' })).toBe(false);
        fireEvent.click(text);

        expect(chooseRow).not.toHaveBeenCalled();
        expect(shown()).toHaveTextContent(FACT);
    });

    it('lets a Space keydown on a clicked icon reach a listener on window, unprevented', () => {
        const onWindowKey = vi.fn();
        window.addEventListener('keydown', onWindowKey);
        renderTip();
        press(icon());

        const notPrevented = fireEvent.keyDown(icon(), { key: ' ' });
        window.removeEventListener('keydown', onWindowKey);

        expect(notPrevented).toBe(true);
        expect(onWindowKey).toHaveBeenCalledTimes(1);
    });

    it('keeps Enter and Space on a keyboard-focused icon from a row that acts on them', () => {
        const chooseRow = vi.fn();
        renderTip(
            <>
                <div
                    role="row"
                    tabIndex={0}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            chooseRow();
                        }
                    }}
                >
                    {tip}
                </div>
                <button type="button">Next</button>
            </>
        );
        const pressBothKeys = () => {
            expect(fireEvent.keyDown(icon(), { key: 'Enter' })).toBe(true);
            expect(fireEvent.keyDown(icon(), { key: ' ' })).toBe(true);
        };

        tabTo(icon());
        expect(shown()).toHaveTextContent(FACT);
        pressBothKeys();
        expect(chooseRow).not.toHaveBeenCalled();

        // A press on the icon the keyboard already focused leaves it keyboard-focused.
        press(icon());
        pressBothKeys();
        expect(chooseRow).not.toHaveBeenCalled();

        // Neither a pointer's earlier focus nor a press that never focused outlasts the keyboard's next focus.
        act(() => screen.getByRole('button', { name: 'Next' }).focus());
        press(icon());
        act(() => screen.getByRole('button', { name: 'Next' }).focus());
        tabTo(icon());
        pressBothKeys();
        fireEvent.pointerDown(icon(), { pointerType: 'mouse', pointerId: 1 });
        act(() => screen.getByRole('button', { name: 'Next' }).focus());
        tabTo(icon());
        pressBothKeys();
        expect(chooseRow).not.toHaveBeenCalled();
    });

    it('lets Enter and Space travel on from an icon that a press focused', () => {
        const rowKey = vi.fn();
        renderTip(
            <div role="row" tabIndex={0} onKeyDown={(event) => rowKey(event.key)}>
                {tip}
            </div>
        );
        press(icon());

        fireEvent.keyDown(icon(), { key: 'Enter' });
        fireEvent.keyDown(icon(), { key: ' ' });

        expect(rowKey.mock.calls).toEqual([['Enter'], [' ']]);
    });

    it('keeps a double press on the icon or on the tip text from reaching the row', () => {
        const openRow = vi.fn();
        renderTip(
            <div role="row" tabIndex={0} onDoubleClick={openRow} onKeyDown={() => {}}>
                {tip}
            </div>
        );
        press(icon());

        fireEvent.doubleClick(icon());
        fireEvent.doubleClick(screen.getByRole('tooltip'));
        expect(openRow).not.toHaveBeenCalled();

        fireEvent.doubleClick(screen.getByRole('row'));
        expect(openRow).toHaveBeenCalledTimes(1);
    });
});
