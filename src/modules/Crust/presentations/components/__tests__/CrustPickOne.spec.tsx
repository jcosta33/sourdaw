import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { CrustPickOne } from '../CrustPickOne';

const OPTIONS = [
    { value: 1, label: 'Off' },
    { value: 2, label: '2×' },
] as const;

function renderPickOne({ deadReason = null }: { deadReason?: string | null } = {}) {
    const onChoose = vi.fn<(value: 1 | 2) => void>();
    render(<CrustPickOne name="Factor" options={OPTIONS} chosen={2} onChoose={onChoose} deadReason={deadReason} />);
    const group = within(screen.getByRole('group', { name: 'Factor' }));

    return { onChoose, key: (name: string) => group.getByRole('button', { name }) };
}

describe('a Crust pick-one group', () => {
    it('presses only the chosen key and reports the key clicked', () => {
        const { key, onChoose } = renderPickOne();

        expect(key('2×')).toHaveAttribute('aria-pressed', 'true');
        expect(key('Off')).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(key('Off'));

        expect(onChoose).toHaveBeenCalledExactlyOnceWith(1);
    });

    it('keeps dead keys focusable, pressed state and reason included, and writes nothing', () => {
        const { key, onChoose } = renderPickOne({ deadReason: 'Turn Saturation on first' });

        for (const name of ['Off', '2×']) {
            expect(key(name)).toHaveAttribute('aria-disabled', 'true');
            expect(key(name)).not.toBeDisabled();
            expect(key(name)).toHaveAccessibleDescription('Turn Saturation on first');
        }
        expect(key('2×')).toHaveAttribute('aria-pressed', 'true');
        key('Off').focus();
        expect(key('Off')).toHaveFocus();

        fireEvent.click(key('Off'));

        expect(onChoose).not.toHaveBeenCalled();
    });

    it('dims keys with no effect, says why and still reports the key clicked', () => {
        const onChoose = vi.fn<(value: 1 | 2) => void>();
        render(
            <CrustPickOne
                name="Factor"
                options={OPTIONS}
                chosen={2}
                onChoose={onChoose}
                noEffectReason="No effect while Mix is 0%."
            />
        );
        const off = screen.getByRole('button', { name: 'Off' });

        expect(off).not.toHaveAttribute('aria-disabled');
        expect(off).toHaveAccessibleDescription('No effect while Mix is 0%.');
        expect(off).toHaveClass('opacity-45');
        fireEvent.click(off);

        expect(onChoose).toHaveBeenCalledExactlyOnceWith(1);
    });
});
