import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import {
    DawMenuSectionLabel,
    DawMenuSeparator,
    DawMenuMutedRow,
    DawMenuDisabledRow,
    DawMenuButton,
    DawMenuControlRow,
} from '../DawMenuParts';

describe('DawMenuParts', () => {
    it('should render DawMenuSectionLabel', () => {
        render(<DawMenuSectionLabel>Sec</DawMenuSectionLabel>);
        expect(screen.getByText('Sec').tagName).toBe('P');
    });

    it('should render DawMenuSeparator', () => {
        const { container } = render(<DawMenuSeparator data-testid="sep" />);
        expect(container.querySelector('[data-testid="sep"]')).toBeInTheDocument();
    });

    it('should render DawMenuMutedRow', () => {
        render(<DawMenuMutedRow>Hint</DawMenuMutedRow>);
        expect(screen.getByText('Hint')).toBeInTheDocument();
    });

    it('should render DawMenuDisabledRow with icon', () => {
        render(<DawMenuDisabledRow icon={<span data-testid="i">!</span>}>No</DawMenuDisabledRow>);
        expect(screen.getByTestId('i')).toBeInTheDocument();
        expect(screen.getByText('No')).toBeInTheDocument();
    });

    it('should render DawMenuButton with shortcut', () => {
        const onClick = vi.fn();
        render(
            <DawMenuButton onClick={onClick} shortcut="⌘S">
                Save
            </DawMenuButton>
        );
        fireEvent.click(screen.getByRole('button', { name: /Save/ }));
        expect(onClick).toHaveBeenCalled();
        expect(screen.getByText('⌘S')).toBeInTheDocument();
    });

    it('marks an active DawMenuButton with a fill and a forced-colours foot', () => {
        render(
            <>
                <DawMenuButton active>Chosen</DawMenuButton>
                <DawMenuButton>Other</DawMenuButton>
            </>
        );
        expect(screen.getByRole('button', { name: 'Chosen' })).toHaveClass('bg-lit/10', 'daw-forced-on');
        expect(screen.getByRole('button', { name: 'Other' })).not.toHaveClass('daw-forced-on');
    });

    it('writes a DawMenuButton at rest in the secondary colour and in the primary one while it is acted on', () => {
        render(<DawMenuButton>Save</DawMenuButton>);
        const row = screen.getByRole('button', { name: 'Save' });
        expect(row).toHaveClass(
            'text-text-secondary',
            'hover:text-text-primary',
            'focus-visible:text-text-primary',
            'data-[state=open]:text-text-primary'
        );
        expect(row).not.toHaveClass('text-text-primary');
    });

    it.each([
        ['aria-checked', true],
        ['aria-checked', 'true'],
        ['aria-pressed', true],
    ])('writes a DawMenuButton with %s=%s in the primary colour at rest and on focus', (attribute, value) => {
        render(<DawMenuButton {...{ [attribute]: value }}>Mute</DawMenuButton>);
        const row = screen.getByRole('button', { name: 'Mute' });
        expect(row).toHaveClass('text-text-primary', 'hover:text-text-primary');
        expect(row).not.toHaveClass('text-text-secondary');
    });

    it('leaves an unchecked DawMenuButton quiet at rest', () => {
        render(<DawMenuButton aria-checked={false}>Mute</DawMenuButton>);
        expect(screen.getByRole('button', { name: 'Mute' })).toHaveClass('text-text-secondary');
    });

    it('keeps a lit DawMenuButton lit at rest and on focus, and primary under the pointer', () => {
        render(
            <DawMenuButton active aria-checked>
                Auto
            </DawMenuButton>
        );
        const row = screen.getByRole('button', { name: 'Auto' });
        expect(row).toHaveClass('text-lit', 'hover:text-text-primary');
        expect(row).not.toHaveClass('text-text-primary', 'focus-visible:text-text-primary');
    });

    it('keeps a destructive DawMenuButton in its own tone at rest and when acted on', () => {
        render(<DawMenuButton tone="danger">Delete</DawMenuButton>);
        const row = screen.getByRole('button', { name: 'Delete' });
        expect(row).toHaveClass('text-destructive');
        expect(row).not.toHaveClass(
            'text-text-secondary',
            'hover:text-text-primary',
            'focus-visible:text-text-primary'
        );
    });

    it('turns a disabled DawMenuButton quiet by its label colour, never by opacity', () => {
        render(<DawMenuButton disabled>Save</DawMenuButton>);
        const button = screen.getByRole('button', { name: /Save/ });
        expect(button).toHaveClass('disabled:text-label-unavailable');
        expect(button).toHaveClass(
            'forced-colors:disabled:text-[GrayText]',
            'forced-colors:disabled:[&_*]:text-[GrayText]'
        );
        expect(button.className).not.toMatch(/opacity-(?!100)/u);
    });

    it('draws the leading slot, a self-coloured icon and the shortcut of a disabled DawMenuButton as unavailable', () => {
        render(
            <DawMenuButton
                disabled
                leadingContent={<span data-testid="icon" className="text-muted-foreground" />}
                shortcut="⌘D"
            >
                Duplicate
            </DawMenuButton>
        );
        const slot = screen.getByTestId('icon').parentElement;
        const shortcut = screen.getByText('⌘D');
        expect(slot).toHaveClass(
            'text-label-unavailable',
            '[&_*]:text-label-unavailable',
            'forced-colors:text-[GrayText]',
            'forced-colors:[&_*]:text-[GrayText]'
        );
        expect(shortcut).toHaveClass(
            'text-label-unavailable',
            '[&_*]:text-label-unavailable',
            'forced-colors:text-[GrayText]',
            'forced-colors:[&_*]:text-[GrayText]'
        );
        expect(shortcut).not.toHaveClass('text-text-tertiary');
    });

    it('keeps a reason inside a disabled entry out of the unavailable colour, which the label takes', () => {
        render(
            <DawMenuButton
                disabled
                trailingContent={<span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>Arm a track first</span>}
            >
                Overdub
            </DawMenuButton>
        );
        const reason = screen.getByText('Arm a track first');

        expect(screen.getByRole('button', { name: /Overdub/ })).toHaveClass('disabled:text-label-unavailable');
        // Important, so that the wrapper's colour for every descendant cannot repaint it.
        expect(reason).toHaveClass('text-text-secondary!', 'forced-colors:text-[CanvasText]!');
        expect(reason).not.toHaveClass('text-label-unavailable');
        expect(reason.parentElement).toHaveClass('[&_*]:text-label-unavailable');
    });

    it('turns a disabled menu row quiet by its label colour, never by opacity', () => {
        render(<DawMenuDisabledRow>No</DawMenuDisabledRow>);
        const row = screen.getByText('No').closest('[aria-disabled="true"]');
        expect(row).toHaveClass('text-label-unavailable');
        expect(row).toHaveClass('forced-colors:text-[GrayText]', 'forced-colors:[&_*]:text-[GrayText]');
        expect(row?.className ?? '').not.toMatch(/opacity-(?!100)/u);
    });
});

describe('DawMenuParts menu shape', () => {
    it('gives a button the shared entry shape', () => {
        render(<DawMenuButton>Save</DawMenuButton>);
        expect(screen.getByRole('button', { name: /Save/ })).toHaveClass(
            'relative',
            'min-h-[26px]',
            'rounded-[3px]',
            'pl-[26px]',
            'pr-2'
        );
    });

    it('puts leading content in the left margin slot so it does not push the label', () => {
        render(<DawMenuButton leadingContent={<span data-testid="tick" />}>Save</DawMenuButton>);
        expect(screen.getByTestId('tick').parentElement).toHaveClass('absolute', 'left-[7px]', 'size-3');
    });

    it('draws a separator as the shared single hairline', () => {
        const { container } = render(<DawMenuSeparator data-testid="sep" />);
        const separator = container.querySelector('[data-testid="sep"]');
        expect(separator).toHaveClass('-mx-1', 'my-[5px]', 'h-px', 'bg-border-soft');
        expect(separator).not.toHaveClass('shadow-[0_1px_0_var(--color-light-edge)]');
    });

    it('aligns section labels and muted rows with the entry label start', () => {
        render(
            <>
                <DawMenuSectionLabel>Sec</DawMenuSectionLabel>
                <DawMenuMutedRow>Hint</DawMenuMutedRow>
            </>
        );
        expect(screen.getByText('Sec')).toHaveClass('pl-[26px]');
        expect(screen.getByText('Hint')).toHaveClass('pl-[26px]');
    });

    it('renders a disabled row 26px high with its icon in the margin slot', () => {
        render(<DawMenuDisabledRow icon={<span data-testid="i">!</span>}>No</DawMenuDisabledRow>);
        expect(screen.getByText('No').parentElement).toHaveClass(
            'min-h-[26px]',
            'py-[5px]',
            'pl-[26px]',
            'text-label-unavailable'
        );
        expect(screen.getByTestId('i').parentElement).toHaveClass('absolute', 'left-[7px]', 'size-3');
    });

    it('sets a disabled row label line box to 16px so the 26px row holds without a fraction', () => {
        render(<DawMenuDisabledRow>No</DawMenuDisabledRow>);
        expect(screen.getByText('No')).toHaveClass('text-caption', 'leading-[16px]');
    });

    it('renders a labelled control row whose label starts at the entry label start', () => {
        render(
            <DawMenuControlRow label="Mix">
                <input aria-label="Mix amount" type="range" />
            </DawMenuControlRow>
        );
        expect(screen.getByText('Mix').parentElement).toHaveClass('h-8', 'pl-[26px]', 'pr-2', 'gap-2.5');
        expect(screen.getByRole('slider', { name: 'Mix amount' })).toBeInTheDocument();
    });
});
