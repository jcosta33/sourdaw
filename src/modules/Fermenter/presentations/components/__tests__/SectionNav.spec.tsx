import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { type FermenterSection, SectionNav } from '../SectionNav';

const SECTION_LABELS: Array<[FermenterSection, string]> = [
    ['osc', 'Oscillator'],
    ['filter', 'Filter'],
    ['env', 'Envelopes'],
    ['mod', 'Modulation'],
    ['fx', 'Effects'],
    ['layers', 'Layers'],
    ['flow', 'Signal Flow'],
    ['scene', 'Scene Morph'],
    ['spectrum', 'Spectrum'],
];

const ID_PREFIX = 'test-fermenter-section';
const PANEL_ID = 'test-fermenter-panel';

function renderSectionNav(active: FermenterSection, onChange = vi.fn()) {
    return render(<SectionNav active={active} onChange={onChange} idPrefix={ID_PREFIX} panelId={PANEL_ID} />);
}

/** The pressed-in shape of a chosen tab, which the shared strip draws inside the taller tab. */
function shapeOf(tab: HTMLElement): HTMLElement {
    const shape = tab.querySelector<HTMLElement>('[data-slot="tab-shape"]');
    if (!shape) {
        throw new Error('Expected the tab to draw its shape');
    }
    return shape;
}

describe('SectionNav', () => {
    it('exposes a named tablist with exactly the active section selected', () => {
        renderSectionNav('filter');

        expect(screen.getByRole('tablist', { name: 'Fermenter sections' })).toBeInTheDocument();
        expect(screen.getAllByRole('tab')).toHaveLength(SECTION_LABELS.length);
        for (const [section, label] of SECTION_LABELS) {
            const tab = screen.getByRole('tab', { name: label });
            expect(tab).toHaveAttribute('aria-selected', String(section === 'filter'));
            expect(tab).toHaveAttribute('id', `${ID_PREFIX}-${section}`);
            expect(tab).toHaveAttribute('aria-controls', PANEL_ID);
        }
    });

    it('gives every section the shared chosen and idle looks, with no colour of its own', () => {
        for (const [section, label] of SECTION_LABELS) {
            const { unmount } = renderSectionNav(section);
            const selectedTab = screen.getByRole('tab', { name: label });
            expect(selectedTab).toHaveAttribute('aria-selected', 'true');
            expect(selectedTab).toHaveClass('text-choice');
            expect(shapeOf(selectedTab)).toHaveClass('daw-recess', 'daw-forced-on');
            expect(selectedTab.outerHTML).not.toMatch(/key-light|key-label|accent-/u);

            for (const [unselectedSection, unselectedLabel] of SECTION_LABELS) {
                if (unselectedSection === section) {
                    continue;
                }
                const unselectedTab = screen.getByRole('tab', { name: unselectedLabel });
                expect(unselectedTab).toHaveAttribute('aria-selected', 'false');
                expect(unselectedTab).toHaveClass('text-choice-idle', 'hover:text-choice');
                expect(unselectedTab).not.toHaveClass('daw-recess');
                expect(shapeOf(unselectedTab)).not.toHaveClass('daw-recess');
                expect(unselectedTab.outerHTML).not.toMatch(/key-light|key-label|accent-/u);
            }
            unmount();
        }
    });

    it.each(SECTION_LABELS)('routes a %s tab click to onChange with that section id', (section, label) => {
        const onChange = vi.fn();
        renderSectionNav('osc', onChange);
        fireEvent.click(screen.getByRole('tab', { name: label }));
        expect(onChange).toHaveBeenCalledWith(section);
    });

    it('uses shared keyboard navigation without changing the section on arrow focus', () => {
        const onChange = vi.fn();
        renderSectionNav('osc', onChange);
        const oscillator = screen.getByRole('tab', { name: 'Oscillator' });
        const filter = screen.getByRole('tab', { name: 'Filter' });
        oscillator.focus();

        fireEvent.keyDown(oscillator, { key: 'ArrowRight' });

        expect(filter).toHaveFocus();
        expect(onChange).not.toHaveBeenCalled();
        fireEvent.click(filter);
        expect(onChange).toHaveBeenCalledExactlyOnceWith('filter');
    });
});
