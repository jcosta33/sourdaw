import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';

import { FERMENTER_PRESETS } from '../../../useCases/fermenterQueries/helpers';
import { usePresetFilter } from '../../hooks/usePresetFilter';
import { PresetBrowser as FilteredPresetBrowser } from '../PresetBrowser';

type Preset = { id: string; name: string; category: string; tags?: string[] };

type BrowserWithFilterProps = {
    userPatches: Array<{ id: string; name: string }>;
    presets: Preset[];
    currentPresetId: string | null;
    onLoadPreset: (presetId: string) => void;
    onStepPreset: (presetId: string) => void;
};

/** The list and the preset slot's keys with one filter between them, held as the panel holds it. */
function PresetBrowser({ onStepPreset, ...props }: BrowserWithFilterProps) {
    const { filter, canStep, stepPreset } = usePresetFilter({ ...props, onStepPreset });
    return (
        <>
            <DevicePresetSlot
                name="Current"
                previousLabel="Previous preset"
                nextLabel="Next preset"
                onPrevious={() => stepPreset(-1)}
                onNext={() => stepPreset(1)}
                disabled={!canStep}
            />
            <FilteredPresetBrowser {...props} filter={filter} />
        </>
    );
}

const FIXTURE_PRESETS: Preset[] = [
    { id: 'p1', name: 'Fermenter — Lead One', category: 'lead', tags: ['analog', 'warm'] },
    { id: 'p2', name: 'Fermenter — Bass Acid', category: 'bass', tags: ['acid', 'aggressive'] },
    { id: 'p3', name: 'Fermenter — Pad Drift', category: 'pad', tags: ['ambient', 'warm'] },
    { id: 'p4', name: 'Fermenter — Lead FM', category: 'lead', tags: ['fm'] },
];

function defaultProps(overrides: Partial<BrowserWithFilterProps> = {}): BrowserWithFilterProps {
    return {
        userPatches: [{ id: 'u1', name: 'My Patch' }],
        presets: FIXTURE_PRESETS,
        onLoadPreset: vi.fn(),
        onStepPreset: vi.fn(),
        currentPresetId: 'p1',
        ...overrides,
    };
}

describe('PresetBrowser', () => {
    describe('initial render', () => {
        it('renders the search input and lists every preset with the "Fermenter — " prefix stripped', () => {
            render(<PresetBrowser {...defaultProps()} />);
            expect(screen.getByRole('textbox', { name: 'Search presets' })).toBeInTheDocument();
            const results = screen.getByRole('region', { name: 'Preset results' });
            expect(results.tabIndex).toBe(0);
            results.focus();
            expect(results).toHaveFocus();
            expect(screen.getByText('Lead One')).toBeTruthy();
            expect(screen.getByText('Bass Acid')).toBeTruthy();
            expect(screen.getByText('Pad Drift')).toBeTruthy();
            // the raw prefixed name must not appear anywhere
            expect(screen.queryByText('Fermenter — Lead One')).toBeNull();
        });

        it('shows the total preset count in the footer', () => {
            render(<PresetBrowser {...defaultProps()} />);
            expect(screen.getByText('4 presets')).toBeTruthy();
        });
    });

    describe('search filtering', () => {
        it('filters by name (case-insensitive substring) and updates the count', () => {
            render(<PresetBrowser {...defaultProps()} />);
            fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'acid' } });
            expect(screen.getByText('Bass Acid')).toBeTruthy();
            expect(screen.queryByText('Lead One')).toBeNull();
            expect(screen.getByText('1 preset')).toBeTruthy();
        });

        it('filters by tag content, not just name', () => {
            render(<PresetBrowser {...defaultProps()} />);
            // "warm" is a tag on Lead One and Pad Drift, not in either name
            fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'WARM' } });
            expect(screen.getByText('Lead One')).toBeTruthy();
            expect(screen.getByText('Pad Drift')).toBeTruthy();
            expect(screen.queryByText('Bass Acid')).toBeNull();
            expect(screen.getByText('2 presets')).toBeTruthy();
        });

        it('renders the empty-state message when nothing matches', () => {
            render(<PresetBrowser {...defaultProps()} />);
            fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'zzzz' } });
            expect(screen.getByRole('status')).toHaveTextContent('No presets found');
            expect(screen.queryByRole('region', { name: 'Preset results' })).not.toBeInTheDocument();
            expect(screen.getByText('0 presets')).toBeTruthy();
        });
    });

    describe('category filtering', () => {
        it('narrows to a category when its pill is clicked and resets the selected tag', () => {
            render(<PresetBrowser {...defaultProps()} />);
            // first select a tag to prove it gets reset on category change
            fireEvent.click(screen.getByRole('button', { name: 'fm' }));
            expect(screen.getByText('1 preset')).toBeTruthy();
            // now switch to the lead category
            fireEvent.click(screen.getByText('Lead', { selector: 'button' }));
            // tag reset → both leads show (Lead One + Lead FM)
            expect(screen.getByText('Lead One')).toBeTruthy();
            expect(screen.getByText('Lead FM')).toBeTruthy();
            expect(screen.queryByText('Bass Acid')).toBeNull();
            expect(screen.getByText('2 presets')).toBeTruthy();
        });

        it('marks the active category pill with the choice label', () => {
            render(<PresetBrowser {...defaultProps()} />);
            const bassPill = screen.getByText('Bass', { selector: 'button' });
            expect(bassPill).toHaveClass('text-choice-idle');
            fireEvent.click(bassPill);
            expect(bassPill).toHaveClass('text-choice');
            expect(bassPill).not.toHaveClass('text-choice-idle');
        });

        it('gives the chosen pill the quiet choice fill and no colour of its own', () => {
            render(<PresetBrowser {...defaultProps()} />);
            const bassPill = screen.getByText('Bass', { selector: 'button' });
            expect(bassPill).not.toHaveClass('bg-choice-fill');
            fireEvent.click(bassPill);
            expect(bassPill).toHaveClass('bg-choice-fill', 'daw-forced-on');
            expect(bassPill.getAttribute('style')).toBeNull();
        });

        it('gives the chosen "All" pill the same quiet fill, with no colour and no star', () => {
            render(<PresetBrowser {...defaultProps()} />);
            const allPill = screen.getByText('All', { selector: 'button' });
            expect(allPill).toHaveClass('bg-choice-fill', 'daw-forced-on');
            expect(allPill.getAttribute('style')).toBeNull();
            expect(screen.getByRole('button', { name: 'My Patches' }).querySelector('svg')).toBeNull();
        });

        it('sets aria-pressed to true on the active category pill', () => {
            render(<PresetBrowser {...defaultProps()} />);
            const allPill = screen.getByText('All', { selector: 'button' });
            const bassPill = screen.getByText('Bass', { selector: 'button' });
            expect(allPill).toHaveAttribute('aria-pressed', 'true');
            expect(bassPill).toHaveAttribute('aria-pressed', 'false');
            fireEvent.click(bassPill);
            expect(allPill).toHaveAttribute('aria-pressed', 'false');
            expect(bassPill).toHaveAttribute('aria-pressed', 'true');
        });
    });

    describe('user patches category', () => {
        it('derives the list from userPatches (not presets) when "My Patches" is selected', () => {
            render(<PresetBrowser {...defaultProps()} />);
            fireEvent.click(screen.getByText('My Patches'));
            expect(screen.getByText('My Patch')).toBeTruthy();
            // preset-derived entries must be gone
            expect(screen.queryByText('Lead One')).toBeNull();
            expect(screen.getByText('1 preset')).toBeTruthy();
        });

        it('hides the tag filter bar in the user category', () => {
            render(<PresetBrowser {...defaultProps()} />);
            // tag bar present in default (all) category
            expect(screen.getByRole('button', { name: 'analog' })).toBeTruthy();
            fireEvent.click(screen.getByText('My Patches'));
            expect(screen.queryByRole('button', { name: 'analog' })).toBeNull();
        });
    });

    describe('tag filtering', () => {
        it('toggles a tag filter on then off', () => {
            render(<PresetBrowser {...defaultProps()} />);
            const acidTag = screen.getByRole('button', { name: 'acid' });
            fireEvent.click(acidTag);
            expect(screen.getByText('Bass Acid')).toBeTruthy();
            expect(screen.queryByText('Lead One')).toBeNull();
            expect(screen.getByText('1 preset')).toBeTruthy();
            // toggling off restores the full list
            fireEvent.click(acidTag);
            expect(screen.getByText('Lead One')).toBeTruthy();
            expect(screen.getByText('4 presets')).toBeTruthy();
        });

        it('highlights the selected tag with the quiet choice fill', () => {
            render(<PresetBrowser {...defaultProps()} />);
            const fmTag = screen.getByRole('button', { name: 'fm' });
            expect(fmTag).not.toHaveClass('bg-choice-fill');
            expect(fmTag).toHaveAttribute('aria-pressed', 'false');
            fireEvent.click(fmTag);
            expect(fmTag).toHaveClass('bg-choice-fill', 'daw-forced-on');
            expect(fmTag).toHaveAttribute('aria-pressed', 'true');
        });
    });

    describe('current-preset highlight', () => {
        it('highlights the same preset identity that filtered stepping uses', () => {
            render(<PresetBrowser {...defaultProps({ currentPresetId: 'p2' })} />);
            expect(screen.getByRole('button', { name: 'Bass Acid' })).toHaveClass('bg-choice-fill', 'daw-forced-on');
            expect(screen.getByRole('button', { name: 'Lead One' })).not.toHaveClass('bg-choice-fill');
        });

        it('does not highlight a same-name successor with a different preset identity', () => {
            const presets = [
                ...FIXTURE_PRESETS,
                { id: 'replacement', name: 'Fermenter — Lead One', category: 'lead', tags: [] },
            ];
            render(<PresetBrowser {...defaultProps({ presets })} />);
            const matches = screen.getAllByRole('button', { name: 'Lead One' });
            expect(matches[0]).toHaveClass('bg-choice-fill');
            expect(matches[0]).toHaveAttribute('aria-current', 'true');
            expect(matches[1]).not.toHaveClass('bg-choice-fill');
            expect(matches[1]).not.toHaveAttribute('aria-current');
        });

        it('leaves every preset unhighlighted when the actual patch has no registry identity', () => {
            render(<PresetBrowser {...defaultProps({ currentPresetId: null })} />);
            expect(screen.getByRole('button', { name: 'Lead One' })).not.toHaveClass('bg-choice-fill');
        });
    });

    describe('load callback', () => {
        it('calls onLoadPreset with the clicked preset id', () => {
            const onLoadPreset = vi.fn();
            render(<PresetBrowser {...defaultProps({ onLoadPreset })} />);
            fireEvent.click(screen.getByText('Pad Drift'));
            expect(onLoadPreset).toHaveBeenCalledWith('p3');
        });
    });

    describe('filtered preset stepping', () => {
        it('steps through search results rather than registry neighbours and wraps at both ends', () => {
            const onStepPreset = vi.fn();
            render(<PresetBrowser {...defaultProps({ onStepPreset })} />);
            fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'warm' } });

            fireEvent.click(screen.getByRole('button', { name: 'Next preset' }));
            expect(onStepPreset).toHaveBeenLastCalledWith('p3');
            fireEvent.click(screen.getByRole('button', { name: 'Previous preset' }));
            expect(onStepPreset).toHaveBeenLastCalledWith('p3');
        });

        it('steps through user patches and wraps from the first patch to the last', () => {
            const onStepPreset = vi.fn();
            render(
                <PresetBrowser
                    {...defaultProps({
                        currentPresetId: 'u1',
                        onStepPreset,
                        userPatches: [
                            { id: 'u1', name: 'My Patch' },
                            { id: 'u2', name: 'Second Patch' },
                        ],
                    })}
                />
            );
            fireEvent.click(screen.getByText('My Patches'));

            fireEvent.click(screen.getByRole('button', { name: 'Previous preset' }));
            expect(onStepPreset).toHaveBeenLastCalledWith('u2');
            fireEvent.click(screen.getByRole('button', { name: 'Next preset' }));
            expect(onStepPreset).toHaveBeenLastCalledWith('u2');
        });

        it('starts at the first filtered result when the current patch is outside the result set', () => {
            const onStepPreset = vi.fn();
            render(<PresetBrowser {...defaultProps({ currentPresetId: 'p2', onStepPreset })} />);
            fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'lead' } });

            fireEvent.click(screen.getByRole('button', { name: 'Next preset' }));
            expect(onStepPreset).toHaveBeenLastCalledWith('p1');
        });

        it('disables both explicitly named stepping controls when no preset matches', () => {
            render(<PresetBrowser {...defaultProps()} />);
            fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'zzzz' } });

            expect(screen.getByRole('button', { name: 'Previous preset' })).toBeDisabled();
            expect(screen.getByRole('button', { name: 'Next preset' })).toBeDisabled();
        });
    });

    it('gives filtering and preset controls minimum targets with legible semantic labels', () => {
        render(<PresetBrowser {...defaultProps()} />);

        expect(screen.getByPlaceholderText('Search presets')).toHaveClass('h-7', 'text-xs');
        for (const chip of [
            screen.getByRole('button', { name: 'Lead', pressed: false }),
            screen.getByRole('button', { name: 'warm' }),
        ]) {
            expect(chip).toHaveClass('h-6', 'text-xs');
        }
        expect(screen.getByRole('button', { name: 'Lead One' })).toHaveClass('min-h-7', 'text-xs', 'py-[5px]');
    });

    describe('a row', () => {
        it('prints its category in "All" and in searches, as a description and not as part of its name', () => {
            render(<PresetBrowser {...defaultProps()} />);
            const row = (): HTMLElement => screen.getByRole('button', { name: 'Bass Acid' });

            expect(row()).toHaveTextContent('Bass AcidBass');
            expect(row()).toHaveAccessibleDescription('Bass');

            fireEvent.click(screen.getByRole('button', { name: 'Bass', pressed: false }));
            expect(row()).toHaveTextContent(/^Bass Acid$/u);
            expect(row()).not.toHaveAccessibleDescription();

            fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'acid' } });
            expect(row()).toHaveAccessibleDescription('Bass');
        });

        it('prints no category beside a saved patch', () => {
            render(<PresetBrowser {...defaultProps()} />);
            fireEvent.click(screen.getByRole('button', { name: 'My Patches' }));
            fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'patch' } });

            const row = screen.getByRole('button', { name: 'My Patch' });
            expect(row).toHaveTextContent(/^My Patch$/u);
            expect(row).not.toHaveAccessibleDescription();
        });

        it('keeps a markup-like, right-to-left or very long name as plain text that may break anywhere', () => {
            const name = `<img src=x> \u05E9\u05DC\u05D5\u05DD ${'x'.repeat(200)}`;
            const { container } = render(<PresetBrowser {...defaultProps({ userPatches: [{ id: 'u1', name }] })} />);
            fireEvent.click(screen.getByRole('button', { name: 'My Patches' }));

            const printed = screen.getByText(name);
            expect(printed).toHaveAttribute('dir', 'auto');
            expect(printed).toHaveClass('min-w-0', 'wrap-anywhere');
            expect(container.querySelector('img')).toBeNull();
        });
    });

    describe('the offered tags', () => {
        // Each second tag stands past the tenth place among the factory presets' tags, so only its own press
        // keeps it offered.
        it.each([
            ['acid', 'diode'],
            ['warm', 'moog'],
        ])('keeps the focus on a tag taken off again after %s, on %s', (first, second) => {
            render(<PresetBrowser {...defaultProps({ presets: FERMENTER_PRESETS })} />);
            fireEvent.click(screen.getByRole('button', { name: first }));
            const chosen = screen.getByRole('button', { name: second });
            chosen.focus();
            fireEvent.click(chosen);

            fireEvent.click(chosen);

            expect(chosen).toHaveFocus();
            expect(chosen).toHaveAttribute('aria-pressed', 'false');
        });

        const offered = (): Array<string | null> =>
            screen
                .getAllByRole('button', { pressed: false })
                .map((key) => key.textContent)
                .filter((label) => label !== null && label === label.toLowerCase());

        it('offers ten tags with the one last pressed at its own place in their order', () => {
            render(<PresetBrowser {...defaultProps({ presets: FERMENTER_PRESETS })} />);
            const untouched = offered();
            expect(untouched).toHaveLength(10);
            expect(untouched).not.toContain('diode');
            fireEvent.click(screen.getByRole('button', { name: 'acid' }));
            fireEvent.click(screen.getByRole('button', { name: 'diode' }));

            fireEvent.click(screen.getByRole('button', { name: 'diode' }));

            expect(offered()).toEqual([...untouched.slice(0, 9), 'diode']);
        });

        it.each([
            ['another category is chosen', () => fireEvent.click(screen.getByRole('button', { name: 'Bass' }))],
            ['another tag is pressed', () => fireEvent.click(screen.getByRole('button', { name: 'fm' }))],
        ])('lets the tag taken off go once %s', (_when, act) => {
            render(<PresetBrowser {...defaultProps({ presets: FERMENTER_PRESETS })} />);
            fireEvent.click(screen.getByRole('button', { name: 'acid' }));
            fireEvent.click(screen.getByRole('button', { name: 'diode' }));
            fireEvent.click(screen.getByRole('button', { name: 'diode' }));

            act();
            fireEvent.click(screen.getByRole('button', { name: 'All' }));

            expect(offered()).not.toContain('diode');
        });

        it('keeps the chosen tag when the search leaves no preset, so that it can be taken off', () => {
            render(<PresetBrowser {...defaultProps()} />);
            fireEvent.click(screen.getByRole('button', { name: 'acid' }));
            fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'zzzz' } });

            const chosen = screen.getByRole('button', { name: 'acid' });
            expect(chosen).toHaveAttribute('aria-pressed', 'true');
            expect(screen.queryByRole('button', { name: 'warm' })).not.toBeInTheDocument();

            fireEvent.click(chosen);
            expect(screen.getByRole('button', { name: 'acid' })).toHaveAttribute('aria-pressed', 'false');
        });

        it('draws no tag row when no result has a tag', () => {
            const { container } = render(<PresetBrowser {...defaultProps()} />);
            const slots = (): number => container.querySelectorAll('[data-slot="key-slot"]').length;
            expect(slots()).toBe(2);

            fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'zzzz' } });

            expect(slots()).toBe(1);
        });
    });
});
