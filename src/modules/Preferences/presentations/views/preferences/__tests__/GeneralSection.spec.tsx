import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';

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
    afterEach(() => {
        delete (window as { sourdaw?: unknown }).sourdaw;
        resetPreferences();
    });

    it('marks the active track height as selected and calls update on click', () => {
        const update = vi.fn();
        render(<GeneralSection prefs={{ ...defaultPreferences, trackHeight: 'compact' }} update={update} />);

        expect(screen.getByRole('radio', { name: 'Compact' })).toBeChecked();
        expect(screen.getByRole('radio', { name: 'Normal' })).not.toBeChecked();

        fireEvent.click(screen.getByRole('radio', { name: 'Large' }));

        expect(update).toHaveBeenCalledWith({ trackHeight: 'large' });
    });

    it('puts an info icon after the names that have more to say, outside any label', () => {
        render(<GeneralSection prefs={defaultPreferences} update={vi.fn()} />);

        const icons = screen.getAllByRole('button', { name: /^About / });

        expect(icons.map((icon) => icon.getAttribute('aria-label'))).toEqual([
            'About Auto Save',
            'About Automatic Backups',
            'About Solo Mode',
        ]);
        expect(icons.map((icon) => icon.previousElementSibling?.textContent)).toEqual([
            'Auto Save',
            'Automatic Backups',
            'Solo Mode',
        ]);
        expect(icons.filter((icon) => icon.closest('label') !== null)).toEqual([]);
    });

    it('calls update with the stored value of the chosen grid snap', () => {
        const update = vi.fn();
        render(<GeneralSection prefs={{ ...defaultPreferences, gridSubdivision: '1/4' }} update={update} />);
        const grid = screen.getByRole('combobox', { name: 'Grid Snap' });

        // The label `1/32` is the 0.125-beat grid, persisted as the beat-fraction value `1/8`.
        const chosen = within(grid).getByRole<HTMLOptionElement>('option', { name: '1/32' });
        fireEvent.change(grid, { target: { value: chosen.value } });

        expect(update).toHaveBeenCalledWith({ gridSubdivision: '1/8' });
    });

    it('lists the grid values in words, with a separator before the triplets and before the dotted', () => {
        render(<GeneralSection prefs={defaultPreferences} update={vi.fn()} />);
        const grid = screen.getByRole('combobox', { name: 'Grid Snap' });

        const entries = Array.from(grid.children, (entry) => (entry.tagName === 'HR' ? '---' : entry.textContent));

        // '1/N' is the 1/N note in 4/4, the same token the piano roll's Snap uses for the same beats (#4853).
        expect(entries).toEqual([
            '1/1',
            '1/4',
            '1/8',
            '1/16',
            '1/32',
            '1/64',
            '1/128',
            '---',
            '1/16 triplet',
            '1/32 triplet',
            '1/64 triplet',
            '---',
            '1/16 dotted',
            '1/32 dotted',
        ]);
    });

    it('offers the grid value only while Snap to Grid is on, and keeps the chosen one', () => {
        resetPreferences();
        updatePreferences({ patch: { gridSubdivision: '1/8T' } });
        render(<StoredGeneralSection />);
        const toggle = screen.getByRole('switch', { name: 'Snap to Grid' });

        fireEvent.click(toggle);
        expect(screen.queryByRole('combobox', { name: 'Grid Snap' })).not.toBeInTheDocument();

        fireEvent.click(toggle);
        expect(screen.getByRole('combobox', { name: 'Grid Snap' })).toHaveValue('1/8T');
    });

    it('shows a stored grid value of off as the switch off, and turns it on with the default value', () => {
        resetPreferences();
        updatePreferences({ patch: { snapToGrid: true, gridSubdivision: 'off' } });
        render(<StoredGeneralSection />);
        const toggle = screen.getByRole('switch', { name: 'Snap to Grid' });

        expect(toggle).not.toBeChecked();
        expect(screen.queryByRole('combobox', { name: 'Grid Snap' })).not.toBeInTheDocument();
        expect(preferencesStore.value).toMatchObject({ snapToGrid: true, gridSubdivision: 'off' });

        fireEvent.click(toggle);

        expect(toggle).toBeChecked();
        expect(preferencesStore.value).toMatchObject({ snapToGrid: true, gridSubdivision: '1/4' });
        const grid = screen.getByRole('combobox', { name: 'Grid Snap' });
        expect(grid).toHaveValue('1/4');
        expect(within(grid).getByRole<HTMLOptionElement>('option', { name: '1/16' }).selected).toBe(true);
    });

    it.each([
        { name: 'Snap to Grid', key: 'snapToGrid' },
        { name: 'Snap to Zero Crossing', key: 'snapToZeroCrossing' },
        { name: 'Auto Save', key: 'autoSave' },
        { name: 'Automatic Backups', key: 'autoBackupEnabled' },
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
                autoBackupEnabled: false,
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

        const policy = /crash recovery runs even when this is off/i;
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
        expect(toggle).toHaveAccessibleDescription(/crash recovery runs even when this is off/i);

        fireEvent.click(toggle);
        expect(screen.getByRole('combobox', { name: 'Auto-save interval' })).toHaveValue('120000');
    });

    it('configures automatic backup interval and retention count when enabled', () => {
        const update = vi.fn();
        render(
            <GeneralSection
                prefs={{
                    ...defaultPreferences,
                    autoBackupEnabled: true,
                    autoBackupIntervalMs: 300_000,
                    autoBackupMaxCount: 10,
                }}
                update={update}
            />
        );

        const policy = /keeps dated copies of your project when it changes/i;
        const toggle = screen.getByRole('switch', { name: 'Automatic Backups' });
        const interval = screen.getByRole('combobox', { name: 'Backup interval' });
        const retention = screen.getByRole('combobox', { name: 'Backups to keep' });
        expect(toggle).toHaveAccessibleDescription(policy);
        expect(interval).toHaveAccessibleDescription(policy);
        expect(retention).toHaveAccessibleDescription(policy);

        fireEvent.change(interval, { target: { value: '60000' } });
        expect(update).toHaveBeenCalledWith({ autoBackupIntervalMs: 60_000 });

        fireEvent.change(retention, { target: { value: '20' } });
        expect(update).toHaveBeenCalledWith({ autoBackupMaxCount: 20 });
    });

    it('offers backup interval and retention count only while Automatic Backups is on, and keeps chosen values', () => {
        resetPreferences();
        updatePreferences({ patch: { autoBackupIntervalMs: 900_000, autoBackupMaxCount: 50 } });
        render(<StoredGeneralSection />);
        const toggle = screen.getByRole('switch', { name: 'Automatic Backups' });

        fireEvent.click(toggle);
        expect(screen.queryByRole('combobox', { name: 'Backup interval' })).not.toBeInTheDocument();
        expect(screen.queryByRole('combobox', { name: 'Backups to keep' })).not.toBeInTheDocument();

        fireEvent.click(toggle);
        expect(screen.getByRole('combobox', { name: 'Backup interval' })).toHaveValue('900000');
        expect(screen.getByRole('combobox', { name: 'Backups to keep' })).toHaveValue('50');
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
        expect(slider).toHaveAttribute('aria-label', 'Metronome volume');
        expect(slider).toHaveAttribute('aria-valuemin', '0');
        expect(slider).toHaveAttribute('aria-valuemax', '100');
        expect(slider).toHaveAttribute('aria-valuenow', '50');
        expect(slider).toHaveAttribute('aria-valuetext', '50%');
        expect(screen.getByText('50%')).toBeInTheDocument();
        fireEvent.keyDown(slider, { key: 'ArrowRight' });

        expect(update).toHaveBeenCalledWith({ metronomeVolume: 0.51 });
    });

    it('rounds fractional gain values to an integer percentage and accessible value', () => {
        const update = vi.fn();
        render(
            <GeneralSection
                prefs={{ ...defaultPreferences, metronomeEnabled: true, metronomeVolume: 0.29 }}
                update={update}
            />
        );

        const slider = screen.getByRole('slider', { name: 'Metronome volume' });
        expect(slider).toHaveAttribute('aria-valuenow', '29');
        expect(slider).toHaveAttribute('aria-valuetext', '29%');
        expect(screen.getByText('29%')).toBeInTheDocument();
        fireEvent.keyDown(slider, { key: 'ArrowRight' });

        expect(update).toHaveBeenCalledWith({ metronomeVolume: 0.3 });
    });

    it('marks the active count-in and calls update with the clicked bar count', () => {
        const update = vi.fn();
        render(<GeneralSection prefs={{ ...defaultPreferences, recordCountIn: 1 }} update={update} />);

        expect(radiosIn('Count-In').map((radio) => radio.textContent)).toEqual(['Off', '1', '2', '4']);
        expect(screen.getByRole('radiogroup', { name: 'Count-In' })).toHaveAccessibleDescription('Length in bars');
        const group = within(screen.getByRole('radiogroup', { name: 'Count-In' }));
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
        expect(screen.getByRole('radiogroup', { name: 'Solo Mode' })).toHaveAccessibleDescription(
            'Solo In Place: mute all others. This is the standard.'
        );

        fireEvent.click(screen.getByRole('radio', { name: 'PFL' }));

        expect(update).toHaveBeenCalledWith({ soloMode: 'pfl' });
    });

    it('does not render a voice command key setting', () => {
        render(<GeneralSection prefs={defaultPreferences} update={vi.fn()} />);

        expect(screen.queryByText('Voice Command Key')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Voice command key/i })).not.toBeInTheDocument();
    });

    it.each([
        { group: 'Track Height', options: ['Compact', 'Normal', 'Large'], start: 'Compact' },
        { group: 'Count-In', options: ['Off', '1', '2', '4'], start: 'Off' },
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

    it('hides Automatic Update Checks off-desktop and shows and toggles it on desktop', () => {
        const update = vi.fn();
        const { unmount } = render(<GeneralSection prefs={defaultPreferences} update={update} />);

        expect(screen.queryByRole('switch', { name: 'Automatic Update Checks' })).not.toBeInTheDocument();
        unmount();

        (window as { sourdaw?: unknown }).sourdaw = {};
        render(<GeneralSection prefs={defaultPreferences} update={update} />);

        const toggle = screen.getByRole('switch', { name: 'Automatic Update Checks' });
        expect(toggle).not.toBeChecked();
        expect(toggle).toHaveAccessibleDescription(/Checks GitHub Releases at most once a day while idle/i);

        fireEvent.click(toggle);
        expect(update).toHaveBeenCalledWith({ checkForUpdatesAutomatically: true });
    });
});
