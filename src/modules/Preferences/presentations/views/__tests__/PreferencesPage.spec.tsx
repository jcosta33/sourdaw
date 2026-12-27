import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { PreferencesPage } from '../PreferencesPage';

describe('PreferencesPage', () => {
    it('keeps the title and actions outside the part that scrolls', () => {
        render(
            <PreferencesPage icon={<span />} title="Keyboard Shortcuts" actions={<button type="button">Reset</button>}>
                <p>Bindings</p>
            </PreferencesPage>
        );

        const scroller = screen.getByText('Bindings').parentElement;

        expect(scroller).toHaveClass('overflow-y-auto');
        expect(scroller).not.toContainElement(screen.getByRole('heading', { level: 2, name: 'Keyboard Shortcuts' }));
        expect(scroller).not.toContainElement(screen.getByRole('button', { name: 'Reset' }));
    });
});
