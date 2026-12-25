import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { useStore } from '#/infra/store/useStore';

import { defaultPreferences, type Preferences } from '../../../../models/Preferences';
import { preferencesStore } from '../../../../stores/preferencesStore';
import { resetPreferences } from '../../../../useCases/resetPreferences';
import { updatePreferences } from '../../../../useCases/updatePreferences';
import { GeneralSection } from '../GeneralSection';

const StoredGeneralSection = () => {
    const prefs = useStore<Preferences>(preferencesStore, defaultPreferences);
    return <GeneralSection prefs={prefs} update={(patch) => updatePreferences({ patch })} />;
};

describe('GeneralSection', () => {
    it('marks the active track height as selected and calls update on click', () => {
        const update = vi.fn();
        render(<GeneralSection prefs={{ ...defaultPreferences, trackHeight: 'compact' }} update={update} />);

        expect(screen.getByRole('button', { name: 'compact' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'normal' })).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(screen.getByRole('button', { name: 'large' }));

        expect(update).toHaveBeenCalledWith({ trackHeight: 'large' });
    });

    it('calls update when a grid snap option is clicked', () => {
        const update = vi.fn();
        render(<GeneralSection prefs={{ ...defaultPreferences, gridSubdivision: '1/4' }} update={update} />);

        // Note-value labels (#4848): the button `1/32` is the 0.125-beat grid,
        // persisted as the beat-fraction value `1/8`.
        fireEvent.click(screen.getByRole('button', { name: '1/32' }));

        expect(update).toHaveBeenCalledWith({ gridSubdivision: '1/8' });
    });

    it('toggles Snap to Grid, Snap to Zero Crossing, Auto Save and Show Minimap', () => {
        const update = vi.fn();
        render(
            <GeneralSection
                prefs={{
                    ...defaultPreferences,
                    snapToGrid: true,
                    snapToZeroCrossing: false,
                    autoSave: true,
                    showMinimap: false,
                }}
                update={update}
            />
        );

        const switches = screen.getAllByRole('switch');
        expect(switches[0]!).toHaveAttribute('aria-checked', 'true');
        expect(switches[1]!).toHaveAttribute('aria-checked', 'false');
        expect(switches[2]!).toHaveAttribute('aria-checked', 'true');
        expect(switches[3]!).toHaveAttribute('aria-checked', 'false');

        fireEvent.click(switches[0]!);
        expect(update).toHaveBeenCalledWith({ snapToGrid: false });

        fireEvent.click(switches[1]!);
        expect(update).toHaveBeenCalledWith({ snapToZeroCrossing: true });

        fireEvent.click(switches[2]!);
        expect(update).toHaveBeenCalledWith({ autoSave: false });

        fireEvent.click(switches[3]!);
        expect(update).toHaveBeenCalledWith({ showMinimap: true });
    });

    it('configures the autosave interval and explains that crash recovery remains active', () => {
        const update = vi.fn();
        render(
            <GeneralSection
                prefs={{ ...defaultPreferences, autoSave: true, autoSaveIntervalMs: 30_000 }}
                update={update}
            />
        );

        const policy = /crash-recovery data still updates/i;
        const autoSaveToggle = screen.getByRole('switch', { name: 'Auto Save' });
        const interval = screen.getByRole('combobox', { name: 'Auto-save interval' });
        expect(autoSaveToggle).toHaveAccessibleDescription(policy);
        expect(interval).toHaveAccessibleDescription(policy);
        fireEvent.change(interval, {
            target: { value: '60000' },
        });

        expect(update).toHaveBeenCalledWith({ autoSaveIntervalMs: 60_000 });
    });

    it('hides the metronome volume slider when the metronome is disabled', () => {
        render(<GeneralSection prefs={{ ...defaultPreferences, metronomeEnabled: false }} update={vi.fn()} />);

        expect(screen.queryByRole('slider', { name: 'Metronome volume' })).not.toBeInTheDocument();
    });

    it('shows and drives the metronome volume slider when the metronome is enabled', () => {
        const update = vi.fn();
        render(
            <GeneralSection
                prefs={{ ...defaultPreferences, metronomeEnabled: true, metronomeVolume: 0.5 }}
                update={update}
            />
        );

        const slider = screen.getByRole('slider', { name: 'Metronome volume' });
        fireEvent.keyDown(slider, { key: 'ArrowRight' });

        expect(update).toHaveBeenCalledWith({ metronomeVolume: expect.any(Number) });
    });

    it('toggles the metronome enabled switch', () => {
        const update = vi.fn();
        render(<GeneralSection prefs={{ ...defaultPreferences, metronomeEnabled: false }} update={update} />);

        const enabledSwitch = (screen.getByText('Enabled').parentElement as HTMLElement).querySelector(
            'button[role="switch"]'
        ) as HTMLElement;
        fireEvent.click(enabledSwitch);

        expect(update).toHaveBeenCalledWith({ metronomeEnabled: true });
    });

    it('marks the active count-in and calls update with the clicked bar count', () => {
        const update = vi.fn();
        render(<GeneralSection prefs={{ ...defaultPreferences, recordCountIn: 1 }} update={update} />);

        const countInRow = screen.getByText('Count-In (bars)').parentElement as HTMLElement;
        const countInButtons = Array.from(countInRow.querySelectorAll('button'));
        const findCountIn = (label: string): HTMLElement | undefined =>
            countInButtons.find((button) => button.textContent === label);

        expect(findCountIn('1')).toHaveAttribute('aria-pressed', 'true');
        expect(findCountIn('Off')).toHaveAttribute('aria-pressed', 'false');
        expect(findCountIn('2')).toHaveAttribute('aria-pressed', 'false');
        expect(findCountIn('4')).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(findCountIn('4') as HTMLElement);

        expect(update).toHaveBeenCalledWith({ recordCountIn: 4 });
    });

    it('hides the pre-roll bars when pre-roll is disabled and toggles it on', () => {
        const update = vi.fn();
        render(<GeneralSection prefs={{ ...defaultPreferences, preRollEnabled: false }} update={update} />);

        const preRollRow = screen.getByText('Pre-roll').closest('div') as HTMLElement;
        const toggleButton = preRollRow.querySelector('button') as HTMLElement;
        expect(toggleButton).toHaveTextContent('Off');
        expect(screen.queryByText('Pre-roll bars')).not.toBeInTheDocument();

        fireEvent.click(toggleButton);

        expect(update).toHaveBeenCalledWith({ preRollEnabled: true });
    });

    it('announces whether pre-roll is on', () => {
        const update = vi.fn();
        const { rerender } = render(
            <GeneralSection prefs={{ ...defaultPreferences, preRollEnabled: false }} update={update} />
        );
        const toggle = screen.getByText('Pre-roll').closest('div')?.querySelector('button');
        expect(toggle).toHaveAttribute('aria-pressed', 'false');

        rerender(<GeneralSection prefs={{ ...defaultPreferences, preRollEnabled: true }} update={update} />);

        expect(toggle).toHaveAttribute('aria-pressed', 'true');
    });

    it('shows the pre-roll bars and calls update with the clicked bar count when pre-roll is enabled', () => {
        const update = vi.fn();
        render(
            <GeneralSection prefs={{ ...defaultPreferences, preRollEnabled: true, preRollBars: 2 }} update={update} />
        );

        const barsRow = screen.getByText('Pre-roll bars').parentElement as HTMLElement;
        const barButtons = Array.from(barsRow.querySelectorAll('button'));
        const findBar = (label: string): HTMLElement | undefined =>
            barButtons.find((button) => button.textContent === label);

        expect(findBar('2')).toHaveAttribute('aria-pressed', 'true');
        expect(findBar('1')).toHaveAttribute('aria-pressed', 'false');
        expect(findBar('4')).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(findBar('4') as HTMLElement);

        expect(update).toHaveBeenCalledWith({ preRollBars: 4 });
    });

    it('marks the active solo mode and calls update with the clicked mode', () => {
        const update = vi.fn();
        render(<GeneralSection prefs={{ ...defaultPreferences, soloMode: 'sip' }} update={update} />);

        expect(screen.getByRole('button', { name: 'SIP' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.queryByRole('button', { name: 'AFL' })).toBeNull();
        expect(screen.getByRole('button', { name: 'PFL' })).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(screen.getByRole('button', { name: 'PFL' }));

        expect(update).toHaveBeenCalledWith({ soloMode: 'pfl' });
    });

    it('renders the current voice command key and calls update after a captured keypress', () => {
        const update = vi.fn();
        render(<GeneralSection prefs={{ ...defaultPreferences, voiceCommandKey: 'v' }} update={update} />);

        expect(screen.getByText('V')).toBeInTheDocument();

        fireEvent.click(screen.getByText('V'));
        fireEvent.keyDown(window, { key: 'k' });

        expect(update).toHaveBeenCalledWith({ voiceCommandKey: 'k' });
    });

    it('presses exactly the chosen grid snap', () => {
        resetPreferences();
        updatePreferences({ patch: { gridSubdivision: '1/4' } });
        render(<StoredGeneralSection />);
        const section = screen.getByText('Grid Snap').closest('section');
        if (section === null) {
            throw new Error('Grid Snap has no section');
        }
        const options = within(section).getAllByRole('button');
        const pressed = () => {
            expect(options.filter((option) => option.getAttribute('aria-pressed') === 'false')).toHaveLength(
                options.length - 1
            );
            return options.filter((option) => option.getAttribute('aria-pressed') === 'true');
        };
        const startingOption = pressed();
        expect(startingOption).toHaveLength(1);

        const nextOption = within(section).getByRole('button', { name: '1/32' });
        expect(startingOption).not.toContain(nextOption);
        fireEvent.click(nextOption);
        expect(pressed()).toEqual([nextOption]);

        fireEvent.click(startingOption[0]!);
        expect(pressed()).toEqual(startingOption);
    });

    it.each([
        { group: 'Count-In (bars)', options: ['Off', '1', '2', '4'], start: 'Off' },
        { group: 'Pre-roll bars', options: ['1', '2', '4'], start: '1' },
        { group: 'Solo Mode', options: ['SIP', 'PFL'], start: 'SIP' },
    ])('draws $group as segments with exactly the chosen one pressed', ({ group, options, start }) => {
        resetPreferences();
        updatePreferences({ patch: { recordCountIn: 0, preRollEnabled: true, preRollBars: 1, soloMode: 'sip' } });
        render(<StoredGeneralSection />);
        const buttons = within(screen.getByRole('group', { name: group })).getAllByRole('button');
        const pressed = () =>
            buttons
                .filter((button) => button.getAttribute('aria-pressed') === 'true')
                .map((button) => button.textContent);

        expect(buttons.map((button) => button.textContent)).toEqual(options);
        for (const button of buttons) {
            expect(button).toHaveAttribute('data-variant', 'segment');
        }
        expect(pressed()).toEqual([start]);

        fireEvent.click(buttons.at(-1)!);

        expect(pressed()).toEqual([options.at(-1)]);
    });

    it('names the pre-roll key "Pre-roll" whether it is on or off', () => {
        resetPreferences();
        updatePreferences({ patch: { preRollEnabled: false } });
        render(<StoredGeneralSection />);
        const key = screen.getByRole('button', { name: 'Pre-roll' });
        expect(key).toHaveTextContent('Off');
        expect(key).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(key);

        expect(screen.getByRole('button', { name: 'Pre-roll' })).toBe(key);
        expect(key).toHaveTextContent('On');
        expect(key).toHaveAttribute('aria-pressed', 'true');
    });

    it('presses exactly the chosen track height', () => {
        resetPreferences();
        updatePreferences({ patch: { trackHeight: 'compact' } });
        render(<StoredGeneralSection />);
        const pressed = () =>
            ['compact', 'normal', 'large'].map((name) =>
                screen.getByRole('button', { name }).getAttribute('aria-pressed')
            );
        expect(pressed()).toEqual(['true', 'false', 'false']);

        fireEvent.click(screen.getByRole('button', { name: 'large' }));
        expect(pressed()).toEqual(['false', 'false', 'true']);

        fireEvent.click(screen.getByRole('button', { name: 'normal' }));
        expect(pressed()).toEqual(['false', 'true', 'false']);
    });
});
