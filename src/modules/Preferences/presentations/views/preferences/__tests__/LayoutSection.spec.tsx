import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { useStore } from '#/infra/store/useStore';

import { defaultPreferences, type Preferences } from '../../../../models/Preferences';
import { preferencesStore } from '../../../../stores/preferencesStore';
import { resetPreferences } from '../../../../useCases/resetPreferences';
import { updatePreferences } from '../../../../useCases/updatePreferences';
import { LayoutSection } from '../LayoutSection';

const StoredLayoutSection = () => {
    const prefs = useStore<Preferences>(preferencesStore, defaultPreferences);
    return <LayoutSection prefs={prefs} update={(patch) => updatePreferences({ patch })} />;
};

function findButtonByRow(rowLabel: string, buttonText: 'Left' | 'Right'): HTMLElement | undefined {
    const row = screen.getByText(rowLabel).closest('div');
    return row ? Array.from(row.querySelectorAll('button')).find((b) => b.textContent === buttonText) : undefined;
}

describe('LayoutSection', () => {
    it('marks the current placement of the Browser and Inspector panels as selected', () => {
        render(
            <LayoutSection
                prefs={{
                    ...defaultPreferences,
                    panelPlacementSidebar: 'left',
                    panelPlacementInspector: 'right',
                }}
                update={vi.fn()}
            />
        );

        expect(findButtonByRow('Browser (Sidebar)', 'Left')).toHaveAttribute('aria-pressed', 'true');
        expect(findButtonByRow('Browser (Sidebar)', 'Right')).toHaveAttribute('aria-pressed', 'false');
        expect(findButtonByRow('Inspector', 'Right')).toHaveAttribute('aria-pressed', 'true');
        expect(findButtonByRow('Inspector', 'Left')).toHaveAttribute('aria-pressed', 'false');
    });

    it('calls update with the clicked side for the Browser panel', () => {
        const update = vi.fn();
        render(<LayoutSection prefs={{ ...defaultPreferences, panelPlacementSidebar: 'left' }} update={update} />);

        const rightButton = findButtonByRow('Browser (Sidebar)', 'Right');
        expect(rightButton).toBeDefined();
        if (rightButton) {
            fireEvent.click(rightButton);
        }

        expect(update).toHaveBeenCalledWith({ panelPlacementSidebar: 'right' });
    });

    it('calls update with the clicked side for the Chat panel', () => {
        const update = vi.fn();
        render(<LayoutSection prefs={{ ...defaultPreferences, panelPlacementChat: 'right' }} update={update} />);

        const leftButton = findButtonByRow('Chat Panel', 'Left');
        expect(leftButton).toBeDefined();
        if (leftButton) {
            fireEvent.click(leftButton);
        }

        expect(update).toHaveBeenCalledWith({ panelPlacementChat: 'left' });
    });

    it('calls update with the clicked side for the AI Generation panel', () => {
        const update = vi.fn();
        render(<LayoutSection prefs={{ ...defaultPreferences, panelPlacementAi: 'right' }} update={update} />);

        const leftButton = findButtonByRow('AI Generation', 'Left');
        expect(leftButton).toBeDefined();
        if (leftButton) {
            fireEvent.click(leftButton);
        }

        expect(update).toHaveBeenCalledWith({ panelPlacementAi: 'left' });
    });

    it.each(['Browser (Sidebar)', 'Inspector', 'Chat Panel', 'AI Generation'])(
        'presses exactly the chosen side of the %s row',
        (rowLabel) => {
            resetPreferences();
            render(<StoredLayoutSection />);
            const pressed = () =>
                (['Left', 'Right'] as const).map((side) =>
                    findButtonByRow(rowLabel, side)?.getAttribute('aria-pressed')
                );
            const choose = (side: 'Left' | 'Right') => {
                const button = findButtonByRow(rowLabel, side);
                if (button === undefined) {
                    throw new Error(`${rowLabel} has no ${side} button`);
                }
                fireEvent.click(button);
            };

            choose('Right');
            expect(pressed()).toEqual(['false', 'true']);

            choose('Left');
            expect(pressed()).toEqual(['true', 'false']);
        }
    );

    it('draws every side as a segment at the key height', () => {
        render(<LayoutSection prefs={defaultPreferences} update={vi.fn()} />);

        const sides = screen.getAllByRole('button');
        expect(sides).toHaveLength(8);
        for (const side of sides) {
            expect(side).toHaveAttribute('data-variant', 'segment');
            expect(side).toHaveAttribute('data-size', 'sm');
        }
    });
});
