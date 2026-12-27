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

    it('keeps each selected section’s accent styling', () => {
        const accents: Record<FermenterSection, string> = {
            osc: 'lavender',
            filter: 'cyan',
            env: 'mint',
            mod: 'peach',
            fx: 'lavender',
            layers: 'mint',
            flow: 'cyan',
            scene: 'lavender',
            spectrum: 'peach',
        };

        for (const [section, label] of SECTION_LABELS) {
            const { unmount } = renderSectionNav(section);
            expect(screen.getByRole('tab', { name: label })).toHaveClass(
                `[--key-light:var(--color-accent-${accents[section]})]`,
                'text-key-label'
            );
            for (const [unselectedSection, unselectedLabel] of SECTION_LABELS) {
                if (unselectedSection === section) {
                    continue;
                }
                const unselectedTab = screen.getByRole('tab', { name: unselectedLabel });
                expect(unselectedTab).not.toHaveClass(
                    `[--key-light:var(--color-accent-${accents[unselectedSection]})]`
                );
                expect(unselectedTab).not.toHaveClass('text-key-label');
                expect(unselectedTab).toHaveClass('text-choice-idle');
            }
            unmount();
        }
    });

    it('sizes every section tab to the metadata text and tight padding', () => {
        renderSectionNav('osc');

        for (const [, label] of SECTION_LABELS) {
            expect(screen.getByRole('tab', { name: label })).toHaveClass(
                'h-6',
                'px-1',
                'py-0.5',
                'text-[length:var(--text-metadata)]'
            );
        }
    });

    it('keeps the selected label its lit colour on hover while unselected tabs use foreground hover text', () => {
        for (const [section, label] of SECTION_LABELS) {
            const { unmount } = renderSectionNav(section);
            const selectedTab = screen.getByRole('tab', { name: label });
            expect(selectedTab).toHaveAttribute('aria-selected', 'true');
            expect(selectedTab).toHaveClass('hover:text-key-label');
            expect(selectedTab).not.toHaveClass('hover:text-choice');

            for (const [unselectedSection, unselectedLabel] of SECTION_LABELS) {
                if (unselectedSection === section) {
                    continue;
                }
                const unselectedTab = screen.getByRole('tab', { name: unselectedLabel });
                expect(unselectedTab).toHaveAttribute('aria-selected', 'false');
                expect(unselectedTab).toHaveClass('hover:text-choice');
                expect(unselectedTab).not.toHaveClass('hover:text-key-label');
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
