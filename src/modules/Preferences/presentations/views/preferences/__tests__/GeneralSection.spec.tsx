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

const radiosIn = (group: string) => within(screen.getByRole('radiogroup', { name: group })).getAllByRole('radio');

describe('GeneralSection', () => {
    it('marks the active track height as selected and calls update on click', () => {
        const update = vi.fn();
        render(<GeneralSection prefs={{ ...defaultPreferences, trackHeight: 'compact' }} update={update} />);

        expect(screen.getByRole('radio', { name: 'Compact' })).toBeChecked();
        expect(screen.getByRole('radio', { name: 'Normal' })).not.toBeChecked();

        fireEvent.click(screen.getByRole('radio', { name: 'Large' }));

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

    it.each([
        { name: 'Snap to Grid', key: 'snapToGrid' },
        { name: 'Snap to Zero Crossing', key: 'snapToZeroCrossing' },
        { name: 'Auto Save', key: 'autoSave' },
        { name: 'Show Minimap', key: 'showMinimap' },
        { name: 'Metronome', key: 'metronomeEnabled' },
        { name: 'Pre-roll', key: 'preRollEnabled' },
    ] as const)('shows and toggles the $name switch', ({ name, key }) => {
        resetPreferences();
        updatePreferences({
            patch: {
                snapToGrid: false,
                snapToZeroCrossing: false,
                autoSave: false,
                showMinimap: false,
                metronomeEnabled: false,
                preRollEnabled: false,
            },
        });
        render(<StoredGeneralSection />);
        const toggle = screen.getByRole('switch', { name });
        expect(toggle).not.toBeChecked();

        fireEvent.click(toggle);

        expect(screen.getByRole('switch', { name })).toBe(toggle);
        expect(toggle).toBeChecked();
        expect(preferencesStore.value?.[key]).toBe(true);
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

    it('offers the autosave interval only while Auto Save is on, and keeps the chosen one', () => {
        resetPreferences();
        updatePreferences({ patch: { autoSaveIntervalMs: 120_000 } });
        render(<StoredGeneralSection />);
        const toggle = screen.getByRole('switch', { name: 'Auto Save' });

        fireEvent.click(toggle);
        expect(screen.queryByRole('combobox', { name: 'Auto-save interval' })).not.toBeInTheDocument();
        expect(toggle).toHaveAccessibleDescription(/crash-recovery data still updates/i);

        fireEvent.click(toggle);
        expect(screen.getByRole('combobox', { name: 'Auto-save interval' })).toHaveValue('120000');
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
        expect(screen.getByText('50%')).toBeInTheDocument();
        fireEvent.keyDown(slider, { key: 'ArrowRight' });

        expect(update).toHaveBeenCalledWith({ metronomeVolume: expect.any(Number) });
    });

    it('marks the active count-in and calls update with the clicked bar count', () => {
        const update = vi.fn();
        render(<GeneralSection prefs={{ ...defaultPreferences, recordCountIn: 1 }} update={update} />);

        expect(radiosIn('Count-In (bars)').map((radio) => radio.textContent)).toEqual(['Off', '1', '2', '4']);
        const group = within(screen.getByRole('radiogroup', { name: 'Count-In (bars)' }));
        expect(group.getByRole('radio', { name: '1' })).toBeChecked();

        fireEvent.click(group.getByRole('radio', { name: '4' }));

        expect(update).toHaveBeenCalledWith({ recordCountIn: 4 });
    });

    it('offers the pre-roll bars only while pre-roll is on', () => {
        const update = vi.fn();
        render(<GeneralSection prefs={{ ...defaultPreferences, preRollEnabled: false }} update={update} />);

        expect(screen.queryByRole('radiogroup', { name: 'Pre-roll bars' })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('switch', { name: 'Pre-roll' }));

        expect(update).toHaveBeenCalledWith({ preRollEnabled: true });
    });

    it('shows the pre-roll bars and calls update with the clicked bar count when pre-roll is enabled', () => {
        const update = vi.fn();
        render(
            <GeneralSection prefs={{ ...defaultPreferences, preRollEnabled: true, preRollBars: 2 }} update={update} />
        );

        const group = within(screen.getByRole('radiogroup', { name: 'Pre-roll bars' }));
        expect(group.getByRole('radio', { name: '2' })).toBeChecked();

        fireEvent.click(group.getByRole('radio', { name: '4' }));

        expect(update).toHaveBeenCalledWith({ preRollBars: 4 });
    });

    it('marks the active solo mode, explains it and calls update with the clicked mode', () => {
        const update = vi.fn();
        render(<GeneralSection prefs={{ ...defaultPreferences, soloMode: 'sip' }} update={update} />);

        expect(screen.getByRole('radio', { name: 'SIP' })).toBeChecked();
        expect(screen.queryByRole('radio', { name: 'AFL' })).toBeNull();
        expect(screen.getByRole('radio', { name: 'PFL' })).not.toBeChecked();
        expect(screen.getByText('Solo In Place: mute all others. This is the standard.')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('radio', { name: 'PFL' }));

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
        const section = screen.getByRole('group', { name: 'Grid Snap' });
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
        { group: 'Track Height', options: ['Compact', 'Normal', 'Large'], start: 'Compact' },
        { group: 'Count-In (bars)', options: ['Off', '1', '2', '4'], start: 'Off' },
        { group: 'Pre-roll bars', options: ['1', '2', '4'], start: '1' },
        { group: 'Solo Mode', options: ['SIP', 'PFL'], start: 'SIP' },
    ])('draws $group as segments with exactly the chosen one checked', ({ group, options, start }) => {
        resetPreferences();
        updatePreferences({
            patch: {
                trackHeight: 'compact',
                recordCountIn: 0,
                preRollEnabled: true,
                preRollBars: 1,
                soloMode: 'sip',
            },
        });
        render(<StoredGeneralSection />);
        const radios = radiosIn(group);
        const checked = () =>
            radios.filter((radio) => radio.getAttribute('aria-checked') === 'true').map((radio) => radio.textContent);

        expect(radios.map((radio) => radio.textContent)).toEqual(options);
        expect(checked()).toEqual([start]);

        fireEvent.click(radios.at(-1)!);
        expect(checked()).toEqual([options.at(-1)]);

        fireEvent.click(radios[0]!);
        expect(checked()).toEqual([options[0]]);
    });
});
