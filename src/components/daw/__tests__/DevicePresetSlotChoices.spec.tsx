import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { DevicePresetSlot } from '../DevicePresetSlot';

const NAME_CLASS_NAME =
    'min-w-0 flex-1 translate-y-[0.5px] truncate text-center text-[12.5px] font-[450] leading-7 text-text-primary';
const boxClassName = (width: string): string =>
    `daw-recess flex h-7 ${width} shrink-0 items-center rounded-sm px-0.5 ${FORCED_EDGE_CLASS_NAME}`;
const ITEMS = [
    { id: 'a1', name: 'Pattern A1' },
    { id: 'b1', name: 'Pattern B1' },
];

const keys = () => ({ onPrevious: vi.fn(), onNext: vi.fn(), previousLabel: 'Previous', nextLabel: 'Next' });
const choices = (onChoose = vi.fn()) => ({ label: 'choose pattern', items: ITEMS, chosenId: 'a1', onChoose });

function openList(): HTMLElement {
    const trigger = screen.getByRole('button', { name: 'Pattern A1, choose pattern' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    return trigger;
}

describe('DevicePresetSlot without choices', () => {
    it.each([
        { width: undefined, widthClass: 'w-[214px]' },
        { width: 'compact' as const, widthClass: 'w-[128px]' },
    ])('keeps the name as text between two keys at $widthClass', ({ width, widthClass }) => {
        render(<DevicePresetSlot name="Pattern A1" width={width} {...keys()} />);
        const name = screen.getByText('Pattern A1');
        const box = name.parentElement;

        expect(box).toHaveAttribute('class', boxClassName(widthClass));
        const parts = Array.from(box?.children ?? []);
        expect(parts).toHaveLength(3);
        expect(parts[0]).toContainElement(screen.getByRole('button', { name: 'Previous' }));
        expect(parts[1]).toBe(name);
        expect(parts[2]).toContainElement(screen.getByRole('button', { name: 'Next' }));
        expect(name).toHaveAttribute('class', NAME_CLASS_NAME);
        expect(name).not.toHaveAttribute('id');
        expect(screen.getAllByRole('button')).toHaveLength(2);
    });
});

describe('DevicePresetSlot with choices', () => {
    it('makes the name a flat button in the same box, named by the text it shows and what it does', () => {
        render(<DevicePresetSlot name="Pattern A1" width="compact" choices={choices()} {...keys()} />);
        const trigger = screen.getByRole('button', { name: 'Pattern A1, choose pattern' });
        const name = within(trigger).getByText('Pattern A1');

        expect(trigger).not.toHaveAttribute('aria-describedby');
        expect(name).not.toHaveAttribute('aria-live');
        expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
        expect(trigger.parentElement).toHaveAttribute('class', boxClassName('w-[128px]'));
        expect(name).toHaveAttribute('class', NAME_CLASS_NAME);
        expect(trigger.className).not.toMatch(/daw-recess|daw-key/);
    });

    it('lists every choice with the chosen one checked, and chooses another', async () => {
        const onChoose = vi.fn();
        render(<DevicePresetSlot name="Pattern A1" choices={choices(onChoose)} {...keys()} />);
        const trigger = openList();

        expect(screen.getByRole('menuitemradio', { name: 'Pattern A1' })).toHaveAttribute('aria-checked', 'true');
        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Pattern B1' }));

        expect(onChoose.mock.calls).toEqual([['b1']]);
        await waitFor(() => expect(trigger).toHaveFocus());
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('takes Escape for the list alone, and hands focus back to the name', async () => {
        const prevented: boolean[] = [];
        const listen = (event: KeyboardEvent): void => {
            prevented.push(event.defaultPrevented);
        };
        render(<DevicePresetSlot name="Pattern A1" choices={choices()} {...keys()} />);
        const trigger = openList();
        document.addEventListener('keydown', listen);

        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
        document.removeEventListener('keydown', listen);

        expect(prevented).toEqual([true]);
        await waitFor(() => expect(trigger).toHaveFocus());
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('asks for a list at least as wide as the box: the name button and the two keys and padding beside it', () => {
        render(<DevicePresetSlot name="Pattern A1" choices={choices()} {...keys()} />);
        openList();

        expect(screen.getByRole('menu')).toHaveClass(
            'min-w-[max(10rem,calc(var(--radix-dropdown-menu-trigger-width)+56px))]'
        );
        expect(screen.getByRole('menu')).toHaveAttribute('data-align', 'start');
    });

    it('keeps both step keys working beside the name', () => {
        const stepKeys = keys();
        render(<DevicePresetSlot name="Pattern A1" choices={choices()} {...stepKeys} />);

        fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
        fireEvent.click(screen.getByRole('button', { name: 'Next' }));

        expect([stepKeys.onPrevious.mock.calls.length, stepKeys.onNext.mock.calls.length]).toEqual([1, 1]);
    });

    it('keeps a disabled name in the text colour in forced colours, and greys only the two keys', () => {
        const only = { ...choices(), items: ITEMS.slice(0, 1) };
        render(<DevicePresetSlot name="Pattern A1" choices={only} disabled {...keys()} />);
        const trigger = screen.getByRole('button', { name: 'Pattern A1, choose pattern' });

        expect(trigger).toBeDisabled();
        expect(within(trigger).getByText('Pattern A1')).toHaveClass('forced-colors:text-[CanvasText]');
        for (const key of ['Previous', 'Next']) {
            expect(screen.getByRole('button', { name: key })).toHaveClass('forced-colors:disabled:text-[GrayText]');
        }
    });

    it('announces a new name once, from the one hidden region that stays beside the button', () => {
        const props = { choices: choices(), ...keys() };
        const { container, rerender } = render(<DevicePresetSlot name="Pattern A1" {...props} />);
        const region = container.querySelector('[aria-live="polite"]');

        rerender(<DevicePresetSlot name="Pattern B1" {...props} />);

        const trigger = screen.getByRole('button', { name: 'Pattern B1, choose pattern' });
        expect(container.querySelectorAll('[aria-live]')).toHaveLength(1);
        expect(container.querySelector('[aria-live="polite"]')).toBe(region);
        expect(region).toHaveTextContent('Pattern B1');
        expect(region).toHaveClass('sr-only');
        expect(trigger.querySelector('[aria-live]')).toBeNull();
        expect(region?.parentElement).toBe(trigger.parentElement);
    });
});
