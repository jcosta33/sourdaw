import { useState, type ReactElement } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DawFoldRow } from '../DawFoldRow';

function Harness({ onExpandedChange }: { onExpandedChange: (expanded: boolean) => void }): ReactElement {
    const [expanded, setExpanded] = useState(false);
    return (
        <>
            <DawFoldRow
                label="Timing"
                value="1/16 swing"
                expanded={expanded}
                onExpandedChange={(next) => {
                    setExpanded(next);
                    onExpandedChange(next);
                }}
                panelId="timing-panel"
            />
            {expanded ? <div id="timing-panel">Panel</div> : null}
        </>
    );
}

describe('DawFoldRow', () => {
    it('is a button named by its label and then its value', () => {
        render(<Harness onExpandedChange={vi.fn()} />);

        expect(screen.getByRole('button', { name: 'Timing 1/16 swing' })).toHaveAttribute('type', 'button');
    });

    it('says whether it is open, reports each toggle and points at the panel only while it is there', () => {
        const onExpandedChange = vi.fn();
        render(<Harness onExpandedChange={onExpandedChange} />);
        const row = screen.getByRole('button');

        expect(row).toHaveAttribute('aria-expanded', 'false');
        expect(row).not.toHaveAttribute('aria-controls');

        fireEvent.click(row);
        expect(onExpandedChange).toHaveBeenLastCalledWith(true);
        expect(row).toHaveAttribute('aria-expanded', 'true');
        expect(row).toHaveAttribute('aria-controls', 'timing-panel');
        expect(screen.getByText('Panel')).toHaveAttribute('id', 'timing-panel');

        fireEvent.click(row);
        expect(onExpandedChange).toHaveBeenLastCalledWith(false);
        expect(row).not.toHaveAttribute('aria-controls');
    });

    it('draws the row 26px high', () => {
        render(<Harness onExpandedChange={vi.fn()} />);

        expect(screen.getByRole('button')).toHaveClass('h-[26px]');
    });

    it('does not accept styling', () => {
        const props = { label: 'Timing', expanded: false, onExpandedChange: vi.fn(), panelId: 'panel' };

        render(
            <>
                {/* @ts-expect-error className is not a styling door on this component */}
                <DawFoldRow {...props} className="p-4" />
                {/* @ts-expect-error style is not a styling door on this component */}
                <DawFoldRow {...props} style={{ padding: 4 }} />
            </>
        );

        expect(screen.getAllByRole('button', { name: 'Timing' })).toHaveLength(2);
    });
});
