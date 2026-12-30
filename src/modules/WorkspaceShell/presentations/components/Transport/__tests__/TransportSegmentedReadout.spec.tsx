import { createRef } from 'react';

import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { shortfalls, textColor, tokenColor } from '#/styles/testing/controlSurfaces';
import { THEMES } from '#/styles/testing/themeTokens';

import { TransportSegmentedReadout } from '../TransportSegmentedReadout';

function renderPosition(recording?: boolean): HTMLElement {
    render(
        <TransportSegmentedReadout
            segments={['1', '2', '240']}
            separators={['.', '.']}
            recording={recording}
            onClick={vi.fn()}
            ariaLabel="readout"
        />
    );
    return screen.getByRole('button', { name: 'readout' });
}

/** Every digit and dot takes the button's size and colour, so no part may set its own. */
function expectUnstyledParts(button: HTMLElement): void {
    const parts = Array.from(button.querySelectorAll('span'));
    expect(parts).toHaveLength(5);
    for (const part of parts) {
        expect(part).not.toHaveAttribute('class');
        expect(part).not.toHaveAttribute('style');
    }
}

describe('TransportSegmentedReadout', () => {
    it('invokes onClick when the readout button is clicked', () => {
        const onClick = vi.fn();
        render(
            <TransportSegmentedReadout
                segments={['01', '23', '45']}
                separators={['-', ':']}
                onClick={onClick}
                ariaLabel="Playhead position"
            />
        );
        fireEvent.click(screen.getByRole('button', { name: 'Playhead position' }));
        expect(onClick).toHaveBeenCalledTimes(1);
    });

    it('renders all three segments and both separators', () => {
        render(
            <TransportSegmentedReadout
                segments={[2, 3, '120']}
                separators={['.', '.']}
                onClick={vi.fn()}
                ariaLabel="readout"
            />
        );
        expect(screen.getByText('2')).toBeInTheDocument();
        expect(screen.getByText('3')).toBeInTheDocument();
        expect(screen.getByText('120')).toBeInTheDocument();
        // Two separators, both '.'.
        expect(screen.getAllByText('.')).toHaveLength(2);
    });

    it('draws the digits and dots alone, with no eyebrow label', () => {
        expect(renderPosition().textContent).toBe('1.2.240');
    });

    it('reads in the lit text colour while not recording', () => {
        const button = renderPosition(false);

        expect(button).toHaveClass('text-lit');
        expect(button).not.toHaveClass('text-state-record');
        expectUnstyledParts(button);
    });

    it('reads in the record text colour while recording', () => {
        const button = renderPosition(true);

        expect(button).toHaveClass('text-state-record');
        expect(button).not.toHaveClass('text-lit');
        expectUnstyledParts(button);
    });

    it('gives the third segment the same size and colour as the first two', () => {
        expectUnstyledParts(renderPosition(true));
        expect(screen.getByText('240')).not.toHaveAttribute('class');
    });

    it('draws the digits at the light weight of large text, not the key weight', () => {
        const button = renderPosition();

        expect(button).toHaveClass('[font-weight:var(--weight-large)]');
        expect(button).not.toHaveClass('font-medium');
    });

    it('draws the digits with tabular figures, so that a running position does not shift', () => {
        expect(renderPosition()).toHaveClass('tabular-nums');
    });

    it('attaches the provided refs to the three segment spans', () => {
        const ref1 = createRef<HTMLSpanElement>();
        const ref2 = createRef<HTMLSpanElement>();
        const ref3 = createRef<HTMLSpanElement>();
        render(
            <TransportSegmentedReadout
                segments={['1', '2', '3']}
                separators={['.', '.']}
                firstSegmentRef={ref1}
                secondSegmentRef={ref2}
                thirdSegmentRef={ref3}
                onClick={vi.fn()}
                ariaLabel="readout"
            />
        );
        expect(ref1.current?.textContent).toBe('1');
        expect(ref2.current?.textContent).toBe('2');
        expect(ref3.current?.textContent).toBe('3');
    });

    it.each(THEMES.flatMap((theme) => [false, true].map((recording) => ({ theme, recording }))))(
        'reads the digits at 4.5:1 or better on the recess floor in $theme (recording: $recording)',
        ({ theme, recording }) => {
            const button = renderPosition(recording);
            const painted = Array.from(button.classList)
                .map((className) => textColor(theme, className, button))
                .filter((colour) => colour !== undefined);

            // A colour written inline would never reach the classes measured below.
            expect(button).not.toHaveAttribute('style');
            expect(painted).toHaveLength(1);
            expect(
                painted.flatMap((colour) => shortfalls(theme, colour, [tokenColor(theme, '--color-recess-floor')], 4.5))
            ).toEqual([]);
        }
    );

    it('defaults to not recording when the prop is not provided', () => {
        expect(renderPosition()).toHaveClass('text-lit');
    });
});

describe.each(THEMES)('transport position readout in %s', (theme) => {
    it.each([false, true])('keeps its digits and dots readable on the recess floor (recording: %s)', (recording) => {
        const floor = tokenColor(theme, '--color-recess-floor');
        cleanup();
        render(
            <TransportSegmentedReadout
                segments={['12', '3', '240']}
                separators={['.', ':']}
                recording={recording}
                onClick={() => undefined}
                ariaLabel="Position"
            />
        );
        const button = screen.getByRole('button', { name: 'Position' });
        const painted = Array.from(button.classList)
            .map((className) => textColor(theme, className, button))
            .filter((colour) => colour !== undefined);

        // One colour for every digit and dot: none of them paints its own.
        expect(button.querySelectorAll('[class], [style]')).toHaveLength(0);
        expect(painted).toHaveLength(1);
        expect(painted.flatMap((colour) => shortfalls(theme, colour, [floor], 4.5))).toEqual([]);
    });
});
