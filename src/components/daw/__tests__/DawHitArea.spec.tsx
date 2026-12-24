import { createRef } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DawHitArea } from '../DawHitArea';

describe('DawHitArea', () => {
    it('is a focusable native button that leaves Enter and Space to the browser', () => {
        render(<DawHitArea aria-label="Press">Pad</DawHitArea>);
        const area = screen.getByRole('button', { name: 'Press' });

        area.focus();

        expect(area).toHaveFocus();
        expect(area).toBeInstanceOf(HTMLButtonElement);
        expect(area).toHaveAttribute('type', 'button');
        expect(fireEvent.keyDown(area, { key: 'Enter' })).toBe(true);
        expect(fireEvent.keyDown(area, { key: ' ' })).toBe(true);
    });

    it('passes state, handlers, ref, title, data attributes and a labelling element through', () => {
        const onClick = vi.fn();
        const ref = createRef<HTMLButtonElement>();
        render(
            <>
                <span id="hit-name">Cell</span>
                <DawHitArea
                    aria-labelledby="hit-name"
                    aria-pressed
                    aria-expanded={false}
                    data-cell="3"
                    onClick={onClick}
                    ref={ref}
                    title="Toggle cell"
                >
                    x
                </DawHitArea>
            </>
        );
        const area = screen.getByRole('button', { name: 'Cell' });

        fireEvent.click(area);

        expect(onClick).toHaveBeenCalledOnce();
        expect(ref.current).toBe(area);
        expect(area).toHaveAttribute('aria-pressed', 'true');
        expect(area).toHaveAttribute('aria-expanded', 'false');
        expect(area).toHaveAttribute('data-cell', '3');
        expect(area).toHaveAttribute('title', 'Toggle cell');
    });

    it('does not fire when disabled', () => {
        const onClick = vi.fn();
        render(
            <DawHitArea aria-label="Off" disabled onClick={onClick}>
                x
            </DawHitArea>
        );

        fireEvent.click(screen.getByRole('button', { name: 'Off' }));

        expect(onClick).not.toHaveBeenCalled();
    });

    it('draws its focus ring inset, on a layer above its children', () => {
        render(<DawHitArea aria-label="Ring">x</DawHitArea>);

        expect(screen.getByRole('button', { name: 'Ring' })).toHaveClass(
            'focus-visible:after:outline-2',
            'focus-visible:after:-outline-offset-2',
            'focus-visible:after:outline-solid',
            'relative',
            'after:absolute',
            'after:inset-0',
            'after:z-10',
            'after:pointer-events-none'
        );
    });

    it('requires a name and does not accept styling', () => {
        const styled = { className: 'p-4' };
        render(
            <>
                {/* @ts-expect-error a press area with no accessible name is not allowed */}
                <DawHitArea>a</DawHitArea>
                {/* @ts-expect-error className is not a styling door on this component */}
                <DawHitArea aria-label="b" className="p-4">
                    b
                </DawHitArea>
                {/* @ts-expect-error style is not a styling door on this component */}
                <DawHitArea aria-label="c" style={{ padding: 4 }}>
                    c
                </DawHitArea>
                {/* @ts-expect-error a spread cannot carry styling in either */}
                <DawHitArea aria-label="d" {...styled}>
                    d
                </DawHitArea>
            </>
        );

        expect(screen.getByRole('button', { name: 'c' })).toBeInTheDocument();
    });
});
