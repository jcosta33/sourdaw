import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { type GlutenControlGate } from '../../../models/GlutenTopologyGating';
import { GlutenMonitorKey } from '../GlutenMonitorKey';

// The suite's stand-in draws every tooltip open and inline, which would pass without the real one ever opening.
vi.unmock('#/components/ui/tooltip');

const LIVE: GlutenControlGate = { isInert: false, kind: null, explanation: null, remedy: null };
const REASON = 'Delta does nothing here. Select VCA.';
const INERT: GlutenControlGate = { isInert: true, kind: 'unbuilt', explanation: REASON, remedy: 'Select VCA.' };

describe('GlutenMonitorKey', () => {
    it('toggles and carries no reason while its gate is live', () => {
        const onToggle = vi.fn<() => void>();
        render(<GlutenMonitorKey label="Delta" pressed gate={LIVE} onToggle={onToggle} />);
        const key = screen.getByRole('button', { name: 'Delta' });

        fireEvent.click(key);

        expect(onToggle).toHaveBeenCalledOnce();
        expect(key).toHaveAttribute('aria-pressed', 'true');
        expect(key).not.toHaveAttribute('aria-disabled');
        expect(key).not.toHaveAccessibleDescription();
    });

    it('stays focusable, refuses the press and describes itself with the reason while inert', () => {
        const onToggle = vi.fn<() => void>();
        render(<GlutenMonitorKey label="Delta" pressed={false} gate={INERT} onToggle={onToggle} />);
        const key = screen.getByRole('button', { name: 'Delta' });

        fireEvent.click(key);
        act(() => key.focus());

        expect(onToggle).not.toHaveBeenCalled();
        expect(key).toHaveFocus();
        expect(key).toBeEnabled();
        expect(key).toHaveAttribute('aria-disabled', 'true');
        expect(key).toHaveAttribute('aria-pressed', 'false');
        expect(key).toHaveAccessibleDescription(REASON);
    });

    it('shows the reason in a tooltip on keyboard focus', async () => {
        render(<GlutenMonitorKey label="Delta" pressed={false} gate={INERT} onToggle={vi.fn()} />);

        act(() => screen.getByRole('button', { name: 'Delta' }).focus());

        expect(await screen.findByRole('tooltip')).toHaveTextContent(REASON);
        // With the tooltip open the key is still described by the reason once.
        expect(screen.getByRole('button', { name: 'Delta' })).toHaveAccessibleDescription(REASON);
    });
});
