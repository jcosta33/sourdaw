import { fireEvent, render, screen, within } from '@testing-library/react';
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

function side(panel: string, name: 'Left' | 'Right'): HTMLElement {
    return within(screen.getByRole('radiogroup', { name: panel })).getByRole('radio', { name });
}

describe('LayoutSection', () => {
    it('marks the current placement of the Browser and Inspector panels as chosen', () => {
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

        expect(side('Browser (Sidebar)', 'Left')).toBeChecked();
        expect(side('Browser (Sidebar)', 'Right')).not.toBeChecked();
        expect(side('Inspector', 'Right')).toBeChecked();
        expect(side('Inspector', 'Left')).not.toBeChecked();
    });

    it.each([
        { panel: 'Browser (Sidebar)', key: 'panelPlacementSidebar' },
        { panel: 'Inspector', key: 'panelPlacementInspector' },
        { panel: 'Chat Panel', key: 'panelPlacementChat' },
        { panel: 'AI Generation', key: 'panelPlacementAi' },
    ])('stores the chosen side of the $panel row', ({ panel, key }) => {
        resetPreferences();
        render(<StoredLayoutSection />);

        fireEvent.click(side(panel, 'Right'));
        fireEvent.click(side(panel, 'Left'));
        expect(preferencesStore.value).toHaveProperty(key, 'left');
        expect(side(panel, 'Left')).toBeChecked();

        fireEvent.click(side(panel, 'Right'));
        expect(preferencesStore.value).toHaveProperty(key, 'right');
        expect(side(panel, 'Right')).toBeChecked();
        expect(side(panel, 'Left')).not.toBeChecked();
    });

    it('draws each panel on the side it docks to', () => {
        render(
            <LayoutSection
                prefs={{
                    ...defaultPreferences,
                    panelPlacementSidebar: 'left',
                    panelPlacementInspector: 'right',
                    panelPlacementChat: 'left',
                    panelPlacementAi: 'right',
                }}
                update={vi.fn()}
            />
        );

        const picture = screen.getByRole('img');
        expect(picture).toHaveAccessibleName('On the left: Browser, Chat. On the right: Inspector, AI.');
    });
});
