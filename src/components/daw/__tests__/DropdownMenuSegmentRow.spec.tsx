import { useState, type ComponentProps, type ReactElement } from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '#/components/ui/dropdown-menu';

import { DawSegmentGroup } from '../DawSegmentGroup';
import { DropdownMenuSegmentRow } from '../DropdownMenuSegmentRow';
import { segmentStateClassName } from '../segmentLook';

type Width = 'narrow' | 'normal' | 'wide';

const OPTIONS: readonly { value: Width; label: string; disabled?: boolean }[] = [
    { value: 'narrow', label: 'Narrow' },
    { value: 'normal', label: 'Normal', disabled: true },
    { value: 'wide', label: 'Wide' },
];

type HarnessProps = {
    onChange?: (value: Width) => void;
    initial?: Width;
    itemPointerProps?: ComponentProps<typeof DropdownMenuSegmentRow>['itemPointerProps'];
};

function Harness({ onChange, initial = 'narrow', itemPointerProps }: HarnessProps): ReactElement {
    const [value, setValue] = useState<Width>(initial);
    return (
        <DropdownMenu defaultOpen>
            <DropdownMenuTrigger>Open</DropdownMenuTrigger>
            <DropdownMenuContent>
                <DropdownMenuSegmentRow
                    label="Strips"
                    options={OPTIONS}
                    value={value}
                    onChange={(next) => {
                        setValue(next);
                        onChange?.(next);
                    }}
                    itemPointerProps={itemPointerProps}
                />
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

const part = (name: string): HTMLElement => screen.getByRole('menuitemradio', { name });

const classNames = (value: string): string[] => value.split(' ');

describe('DropdownMenuSegmentRow', () => {
    it('is a group named by its label, with only the chosen part checked', () => {
        render(<Harness />);

        const group = screen.getByRole('group', { name: 'Strips' });

        expect(screen.getAllByRole('menuitemradio').map((item) => item.textContent)).toEqual([
            'Narrow',
            'Normal',
            'Wide',
        ]);
        expect(group).toContainElement(part('Wide'));
        expect(part('Narrow')).toBeChecked();
        expect(part('Normal')).not.toBeChecked();
        expect(part('Wide')).not.toBeChecked();
        expect(part('Normal')).toHaveAttribute('aria-disabled', 'true');
    });

    it.each([
        { how: 'a click', choose: (target: HTMLElement) => fireEvent.click(target) },
        { how: 'Enter', choose: (target: HTMLElement) => fireEvent.keyDown(target, { key: 'Enter' }) },
        { how: 'Space', choose: (target: HTMLElement) => fireEvent.keyDown(target, { key: ' ' }) },
    ])('chooses a part with $how and leaves the menu open', ({ choose }) => {
        const onChange = vi.fn();
        render(<Harness onChange={onChange} />);

        choose(part('Wide'));

        expect(onChange).toHaveBeenCalledExactlyOnceWith('wide');
        expect(part('Wide')).toBeChecked();
        expect(screen.getByRole('menu')).toBeInTheDocument();
    });

    it('refuses an unavailable part by click and by keyboard', () => {
        const onChange = vi.fn();
        render(<Harness onChange={onChange} />);

        fireEvent.click(part('Normal'));
        fireEvent.keyDown(part('Normal'), { key: 'Enter' });
        fireEvent.keyDown(part('Normal'), { key: ' ' });

        expect(onChange).not.toHaveBeenCalled();
        expect(part('Narrow')).toBeChecked();
    });

    it.each([
        { from: 'Narrow', key: 'ArrowDown', to: 'Wide' },
        { from: 'Wide', key: 'ArrowUp', to: 'Narrow' },
        { from: 'Wide', key: 'Home', to: 'Narrow' },
        { from: 'Narrow', key: 'End', to: 'Wide' },
        { from: 'Narrow', key: 'w', to: 'Wide' },
    ])('reaches $to from $from with the menu key $key, without choosing', async ({ from, key, to }) => {
        const onChange = vi.fn();
        render(<Harness onChange={onChange} />);
        part(from).focus();

        fireEvent.keyDown(part(from), { key });

        await waitFor(() => expect(part(to)).toHaveFocus());
        expect(onChange).not.toHaveBeenCalled();
    });

    const chords = ['ArrowUp', 'ArrowDown', 'Home', 'End', 'w'].flatMap((key) =>
        ['metaKey', 'ctrlKey', 'altKey'].map((modifier) => ({ key, modifier }))
    );

    it.each(chords)('leaves $key with $modifier to the app', async ({ key, modifier }) => {
        render(<Harness />);
        part('Narrow').focus();

        const unclaimed = fireEvent.keyDown(part('Narrow'), { key, [modifier]: true });
        // The menu moves focus on a timer, so one queued after the key shows that no move was.
        await new Promise((resolve) => setTimeout(resolve));

        expect(unclaimed).toBe(true);
        expect(part('Narrow')).toHaveFocus();
    });

    it('leaves the focus where it is when its pointer props hold it', () => {
        const hold = (event: { preventDefault: () => void }): void => event.preventDefault();
        render(<Harness itemPointerProps={{ onPointerMove: hold, onPointerLeave: hold }} />);
        part('Narrow').focus();

        fireEvent.pointerMove(part('Wide'), { pointerType: 'mouse' });
        fireEvent.pointerLeave(part('Wide'), { pointerType: 'mouse' });

        expect(part('Narrow')).toHaveFocus();
    });

    it('draws the chosen part as the segment group draws its own, with no tick', () => {
        render(
            <>
                <DawSegmentGroup label="Listen to" options={OPTIONS} value="narrow" onChange={vi.fn()} />
                <Harness />
            </>
        );
        const shared = classNames(segmentStateClassName({ chosen: true, disabled: false }));

        expect(screen.getByRole('radio', { name: 'Narrow', hidden: true })).toHaveClass(...shared);
        expect(part('Narrow')).toHaveClass(...shared);
        expect(part('Narrow')).toHaveClass('focus:bg-choice-fill', 'focus:outline-ring', '[&>span]:hidden');
        expect(part('Narrow')).not.toHaveClass('focus:bg-accent');
    });

    it('draws idle and unavailable parts from the shared looks', () => {
        render(<Harness />);

        expect(part('Wide')).toHaveClass(...classNames(segmentStateClassName({ chosen: false, disabled: false })));
        expect(part('Wide')).not.toHaveClass('focus:bg-accent');
        expect(part('Normal')).toHaveClass(...classNames(segmentStateClassName({ chosen: false, disabled: true })));
        expect(part('Normal')).toHaveClass('data-[disabled]:pointer-events-none');
        expect(part('Normal').className).not.toMatch(/opacity-(?!100)/u);
    });

    it('rests an idle part in the choice tone and brightens it under keyboard focus, not as a menu entry', () => {
        render(<Harness />);

        expect(part('Wide')).toHaveClass('text-choice-idle', 'focus-visible:text-choice');
        expect(part('Wide')).not.toHaveClass('text-text-secondary');
        expect(part('Wide')).not.toHaveClass('focus-visible:text-text-primary');
    });

    it('names the row in the quiet caption tone and marks it for its caller', () => {
        render(
            <DropdownMenu defaultOpen>
                <DropdownMenuTrigger>Open</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuSegmentRow<Width>
                        data-testid="widths"
                        label="Strips"
                        options={OPTIONS}
                        value="narrow"
                        onChange={vi.fn()}
                    />
                </DropdownMenuContent>
            </DropdownMenu>
        );

        expect(screen.getByText('Strips')).toHaveClass('text-text-tertiary');
        expect(screen.getByTestId('widths')).toHaveClass('pl-[26px]');
        expect(screen.getByTestId('widths')).toContainElement(part('Narrow'));
    });

    it('keeps the bright label on a chosen part that is unavailable', () => {
        render(<Harness initial="normal" />);

        expect(part('Normal')).toHaveClass('text-choice', 'data-[disabled]:text-choice');
        expect(part('Normal')).not.toHaveClass('text-label-unavailable');
        expect(part('Normal')).not.toHaveClass('data-[disabled]:text-(--quiet-label)');
    });

    it('does not accept styling', () => {
        const props = { label: 'Strips', options: OPTIONS, value: 'narrow', onChange: vi.fn() } as const;

        render(
            <DropdownMenu defaultOpen>
                <DropdownMenuTrigger>Open</DropdownMenuTrigger>
                <DropdownMenuContent>
                    {/* @ts-expect-error className is not a styling door on this component */}
                    <DropdownMenuSegmentRow<Width> {...props} className="p-4" />
                    {/* @ts-expect-error style is not a styling door on this component */}
                    <DropdownMenuSegmentRow<Width> {...props} style={{ padding: 4 }} />
                </DropdownMenuContent>
            </DropdownMenu>
        );

        expect(screen.getAllByRole('group', { name: 'Strips' })).toHaveLength(2);
    });
});
