import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { useState } from 'react';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { compile } from 'tailwindcss';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { isWithinModalSurface } from '#/modules/CommandInterface/useCases';
import { readStylesheet } from '#/styles/testing/readStylesheet';

import { PreferencesDialog } from '../PreferencesDialog';

const stylesDirectory = resolve(process.cwd(), 'src/styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');

const compiler = await compile(readStylesheet('src/styles/main.css'), {
    base: stylesDirectory,
    loadStylesheet: (id, base) => {
        const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
    },
});

/**
 * What the element's own utilities give it, with any rule under a state outranking the resting ones. Forced
 * colours add the blocks nested for them; they also drop every box shadow, so only an outline is left to see.
 */
function drawn(element: Element, forced: boolean): Map<string, string> {
    const css = compiler.build(Array.from(element.classList));
    const utilities = css.slice(css.indexOf('@layer utilities {'), css.indexOf(':root {'));
    const resting = new Map<string, string>();
    const stated = new Map<string, string>();
    const open: string[] = [];

    for (const line of utilities.split('\n').map((text) => text.trim())) {
        if (line.endsWith('{')) {
            open.push(line.slice(0, -1).trim());
        } else if (line === '}') {
            open.pop();
        } else {
            const [, rule, ...nested] = open;
            const declaration = /^([\w-]+): (.*);$/u.exec(line);
            const reachesColours = nested.every((block) => forced && block === '@media (forced-colors: active)');
            if (declaration && reachesColours && rule?.startsWith('.') && element.matches(rule)) {
                const [, property = '', value = ''] = declaration;
                (rule.includes(':focus-visible') ? stated : resting).set(property, value);
            }
        }
    }

    return new Map([...resting, ...stated]);
}

const mocks = vi.hoisted(() => ({
    useStore: vi.fn((_store: unknown, defaultValue: unknown) => defaultValue),
    preferencesStoreSet: vi.fn(),
    updatePreferences: vi.fn(),
    resetPreferences: vi.fn(),
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: mocks.useStore,
}));

// Spread `importOriginal`: this mock already omitted `MidiDevicePicker`, which
// `MidiSection` (rendered from this dialog) imports from the same barrel. It only
// stayed green because no test in this file opens that section — mount it, or add
// another view to the barrel, and every render here reds on `undefined` (#1393).
vi.mock('#/modules/AudioEngine/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/presentations/views')>()),
    AudioDevicePicker: () => <div data-testid="audio-device-picker" />,
    PluginScanSettings: () => <div data-testid="plugin-scan-settings" />,
}));

vi.mock('../../../stores/preferencesStore', () => ({
    preferencesStore: {
        set: mocks.preferencesStoreSet,
        subscribe: vi.fn(() => () => {}),
    },
}));

vi.mock('../../../useCases/updatePreferences', () => ({
    updatePreferences: mocks.updatePreferences,
}));

vi.mock('../../../useCases/resetPreferences', () => ({
    resetPreferences: mocks.resetPreferences,
}));

// The real section asks the engine which profile it runs, and this file builds no engine.
vi.mock('../preferences/PerformanceSection', () => ({
    PerformanceSection: () => <div data-testid="processing-profile" />,
}));

vi.mock('../preferences/OutputLatencySection', () => ({
    OutputLatencySection: () => <div data-testid="output-latency" />,
}));

vi.mock('../preferences/GeneralSection', () => ({
    GeneralSection: ({ update }: { update: (partial: { soloMode: 'pfl' }) => void }) => (
        <button type="button" onClick={() => update({ soloMode: 'pfl' })}>
            Change solo mode
        </button>
    ),
}));

describe('PreferencesDialog', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('opens on the requested section each time it opens, and keeps the last one when none is requested', () => {
        const { rerender } = render(<PreferencesDialog open={false} onClose={vi.fn()} requestedSection="audio" />);
        expect(screen.queryByTestId('audio-device-picker')).not.toBeInTheDocument();

        rerender(<PreferencesDialog open={true} onClose={vi.fn()} requestedSection="audio" />);
        expect(screen.getByTestId('audio-device-picker')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'General' }));
        expect(screen.queryByTestId('audio-device-picker')).not.toBeInTheDocument();

        rerender(<PreferencesDialog open={false} onClose={vi.fn()} />);
        rerender(<PreferencesDialog open={true} onClose={vi.fn()} />);
        expect(screen.queryByTestId('audio-device-picker')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Change solo mode' })).toBeInTheDocument();
    });

    it('opens Audio, with the processing profile on it, for a request naming the old performance page', () => {
        const { rerender } = render(<PreferencesDialog open={false} onClose={vi.fn()} />);

        rerender(<PreferencesDialog open={true} onClose={vi.fn()} requestedSection="performance" />);

        expect(screen.getByRole('button', { name: 'Audio' })).toHaveAttribute('aria-current', 'page');
        expect(screen.getByRole('heading', { level: 2, name: 'Audio' })).toBeInTheDocument();
        expect(screen.getByTestId('processing-profile')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Performance' })).not.toBeInTheDocument();
    });

    it('opens Appearance, with the panel placements, on a request for the layout section', () => {
        const { rerender } = render(<PreferencesDialog open={false} onClose={vi.fn()} />);

        rerender(<PreferencesDialog open={true} onClose={vi.fn()} requestedSection="layout" />);

        expect(screen.getByRole('button', { name: 'Appearance' })).toHaveAttribute('aria-current', 'page');
        expect(screen.getByRole('region', { name: 'Panel Placement' })).toBeInTheDocument();
    });

    it.each([false, true])('marks a focused page of the page list with one outline (forced colours: %s)', (forced) => {
        render(<PreferencesDialog open={true} onClose={vi.fn()} />);
        const page = screen.getByRole('button', { name: 'Appearance' });

        page.focus();

        const styles = drawn(page, forced);
        expect(styles.get('outline-style')).toBe('solid');
        expect(styles.get('outline-width')).toBe('1px');
        expect(styles.get('outline-color')).toBe('var(--color-ring)');
        expect(styles.get('outline')).toBeUndefined();
        // Without this the button's ring would draw a second mark beside the outline in normal colours.
        expect(styles.get('--tw-ring-shadow')).toContain('calc(0px');
    });

    it('gives only the chosen page of the page list the flat fill and the forced-colours mark', () => {
        render(<PreferencesDialog open={true} onClose={vi.fn()} />);

        fireEvent.click(screen.getByRole('button', { name: 'Appearance' }));

        const chosen = screen.getByRole('button', { name: 'Appearance' });
        const other = screen.getByRole('button', { name: 'General' });
        expect(chosen).toHaveAttribute('aria-current', 'page');
        expect(chosen).toHaveClass('bg-choice-fill', 'daw-forced-on', 'text-choice');
        expect(chosen).not.toHaveClass('daw-recess');
        expect(other).not.toHaveAttribute('aria-current');
        expect(other).toHaveClass('text-choice-idle', 'hover:bg-choice-fill-hover');
        expect(other).not.toHaveClass('bg-choice-fill', 'daw-forced-on');
    });

    it('preserves the dialog shell and navigation layout contracts', () => {
        render(<PreferencesDialog open={true} onClose={vi.fn()} />);

        const dialog = screen.getByRole('dialog');
        const navigation = screen.getByRole('navigation', { name: 'Preferences sections' });
        expect(screen.getByRole('button', { name: 'General' })).toHaveAttribute('aria-current', 'page');
        const sideRail = navigation.parentElement;
        const shell = sideRail?.parentElement;

        expect(dialog).toHaveAccessibleName('Preferences');
        expect(dialog).toHaveClass(
            '@container',
            'h-[640px]',
            'max-h-[calc(100dvh-4rem)]',
            'w-[920px]',
            'max-w-[calc(100vw-4rem)]',
            'overflow-hidden'
        );
        expect(shell).toHaveClass('flex', 'flex-row', 'items-stretch', 'h-full', 'min-h-0', 'overflow-hidden');
        expect(shell?.children).toHaveLength(2);
        expect(shell?.children[0]).toBe(sideRail);
        // General is stubbed in this file, so another page stands for the title and body every page has.
        fireEvent.click(screen.getByRole('button', { name: 'Appearance' }));
        const header = screen.getByRole('heading', { level: 2, name: 'Appearance' });
        const body = screen.getByRole('slider', { name: 'UI Scale' }).closest('.overflow-y-auto');
        expect(body).toHaveClass('flex-1', 'px-8', '[&>*]:shrink-0', 'overflow-y-auto');
        expect(body?.parentElement).toBe(shell?.children[1]);
        expect(shell?.children[1]).toContainElement(header);
        expect(body).not.toContainElement(header);
        expect(sideRail).toHaveClass('w-[176px]', 'overflow-y-auto');
    });

    it('turns the index into one select across the top of a narrow dialog', () => {
        render(<PreferencesDialog open={true} onClose={vi.fn()} />);
        const navigation = screen.getByRole('navigation', { name: 'Preferences sections' });
        const select = screen.getByRole('combobox', { name: 'Preferences section' });

        expect(navigation).toHaveClass('@max-[640px]:hidden');
        expect(select).toHaveClass('hidden', '@max-[640px]:block');
        expect(navigation.parentElement?.parentElement).toHaveClass('@max-[640px]:flex-col');

        fireEvent.change(select, { target: { value: 'audio' } });

        expect(screen.getByTestId('audio-device-picker')).toBeInTheDocument();
        expect(select).toHaveValue('audio');
        expect(screen.getByRole('button', { name: 'Audio' })).toHaveAttribute('aria-current', 'page');
    });

    it('opens with focus on the row of the section it shows', () => {
        render(<PreferencesDialog open={true} onClose={vi.fn()} requestedSection="audio" />);

        expect(screen.getByRole('button', { name: 'Audio' })).toHaveFocus();
    });

    it('moves focus in the index with Up, Down, Home and End without leaving the page', () => {
        render(<PreferencesDialog open={true} onClose={vi.fn()} />);
        const row = (name: string) => screen.getByRole('button', { name });
        const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key });

        press('ArrowUp');
        expect(row('General')).toHaveFocus();
        press('ArrowDown');
        expect(row('Appearance')).toHaveFocus();
        press('End');
        expect(row('Privacy')).toHaveFocus();
        press('ArrowDown');
        expect(row('Privacy')).toHaveFocus();
        press('ArrowUp');
        expect(row('Shortcuts')).toHaveFocus();
        press('ArrowUp');
        expect(row('AI')).toHaveFocus();
        press('Home');
        expect(row('General')).toHaveFocus();
        expect(row('General')).toHaveAttribute('aria-current', 'page');
    });

    it('preserves navigation content and focus order', () => {
        render(<PreferencesDialog open={true} onClose={vi.fn()} />);

        const navigation = screen.getByRole('navigation');
        const rows = within(navigation).getAllByRole('button');

        expect(rows.map((button) => button.textContent.trim())).toEqual([
            'General',
            'Appearance',
            'Audio',
            'MIDI',
            'AI',
            'Shortcuts',
            'Privacy',
        ]);
        expect(rows.every((button) => button.tagName === 'BUTTON')).toBe(true);
        expect(rows.every((button) => button.getAttribute('type') === 'button')).toBe(true);
        expect(rows.every((button) => button.tabIndex === 0)).toBe(true);
        expect(Array.from(navigation.children)).toEqual(rows);

        const buttons = within(screen.getByRole('dialog')).getAllByRole('button');
        expect(buttons.slice(0, 8)).toEqual([...rows, screen.getByRole('button', { name: 'Reset Defaults' })]);
        expect(buttons.at(-1)).toBe(screen.getByRole('button', { name: 'Close' }));
        expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    });

    it('opens the bundled privacy policy from the index with external contact links', () => {
        render(<PreferencesDialog open={true} onClose={vi.fn()} />);

        fireEvent.click(screen.getByRole('button', { name: 'Privacy' }));

        expect(screen.getByRole('button', { name: 'Privacy' })).toHaveAttribute('aria-current', 'page');
        expect(screen.getByRole('heading', { level: 2, name: 'Privacy' })).toBeInTheDocument();
        expect(screen.getByRole('heading', { level: 3, name: 'Local data' })).toBeInTheDocument();
        const issues = screen.getByRole('link', { name: 'GitHub issues' });
        const security = screen.getByRole('link', { name: 'GitHub Private Vulnerability Reporting' });
        expect(issues).toHaveAttribute('href', 'https://github.com/jcosta33/sourdaw/issues');
        expect(security).toHaveAttribute('href', 'https://github.com/jcosta33/sourdaw/security');
        for (const link of [issues, security]) {
            expect(link).toHaveAttribute('target', '_blank');
            expect(link).toHaveAttribute('rel', 'noopener noreferrer');
        }
    });

    it('switches sections through a keyboard-synthesized native-button click', () => {
        render(<PreferencesDialog open={true} onClose={vi.fn()} />);

        const audioButton = screen.getByRole('button', { name: 'Audio' });
        audioButton.focus();
        fireEvent.click(audioButton, { detail: 0 });

        expect(audioButton).toHaveFocus();
        expect(screen.getByTestId('audio-device-picker')).toBeInTheDocument();
        expect(screen.getByTestId('output-latency')).toBeInTheDocument();
        expect(screen.getByTestId('processing-profile')).toBeInTheDocument();
        expect(screen.getByTestId('plugin-scan-settings')).toBeInTheDocument();
    });

    it('should route preference updates through the Workspace update use case', () => {
        render(<PreferencesDialog open={true} onClose={vi.fn()} />);

        fireEvent.click(screen.getByRole('button', { name: 'Change solo mode' }));

        expect(mocks.updatePreferences).toHaveBeenCalledWith({ patch: { soloMode: 'pfl' } });
        expect(mocks.preferencesStoreSet).not.toHaveBeenCalled();
    });

    it('asks before it resets, with focus on Cancel', () => {
        render(<PreferencesDialog open={true} onClose={vi.fn()} />);

        fireEvent.click(screen.getByRole('button', { name: 'Reset Defaults' }));

        const question = screen.getByRole('alertdialog', { name: 'Reset Defaults?' });
        expect(question).toHaveAccessibleDescription(
            'General, Appearance, the processing profile, MIDI channel and velocity, minimap height and transient detection sensitivity go back to their defaults, and Sourdaw may ask about a hosted AI provider again. Devices, plugin folders, AI settings and shortcuts stay as they are.'
        );
        expect(within(question).getByRole('button', { name: 'Cancel' })).toHaveFocus();
        expect(mocks.resetPreferences).not.toHaveBeenCalled();
    });

    it.each(['Cancel', 'Escape'])('resets nothing on %s and returns to the Reset Defaults key', async (way) => {
        const onClose = vi.fn();
        render(<PreferencesDialog open={true} onClose={onClose} />);
        const key = screen.getByRole('button', { name: 'Reset Defaults' });
        key.focus();
        fireEvent.click(key);

        if (way === 'Cancel') {
            fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        } else {
            fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
        }

        await waitFor(() => {
            expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
            expect(key).toHaveFocus();
        });
        expect(mocks.resetPreferences).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('resets through the reset use case on Reset and stays open', async () => {
        const onClose = vi.fn();
        render(<PreferencesDialog open={true} onClose={onClose} />);
        fireEvent.click(screen.getByRole('button', { name: 'Reset Defaults' }));

        fireEvent.click(screen.getByRole('button', { name: 'Reset' }));

        expect(mocks.resetPreferences).toHaveBeenCalledTimes(1);
        expect(mocks.preferencesStoreSet).not.toHaveBeenCalled();
        await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
        expect(onClose).not.toHaveBeenCalled();
    });

    // The app's shortcuts leave keys from inside a modal surface alone, so Delete on a focused key deletes no clip.
    it('keeps every index row and question key inside a modal surface', () => {
        render(<PreferencesDialog open={true} onClose={vi.fn()} />);
        const rows = within(screen.getByRole('navigation')).getAllByRole('button');
        const reset = screen.getByRole('button', { name: 'Reset Defaults' });
        expect([...rows, reset].every((key) => isWithinModalSurface(key))).toBe(true);

        fireEvent.click(reset);

        const answers = within(screen.getByRole('alertdialog')).getAllByRole('button');
        expect(answers).toHaveLength(2);
        expect(answers.every((key) => isWithinModalSurface(key))).toBe(true);
    });

    it('closes from the Close key and the dialog Escape interaction', () => {
        const onClose = vi.fn();
        const { rerender } = render(<PreferencesDialog open={true} onClose={onClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
        expect(onClose).toHaveBeenCalledTimes(1);

        rerender(<PreferencesDialog open={true} onClose={onClose} />);
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(onClose).toHaveBeenCalledTimes(2);
    });

    it('returns focus to the control that opened it after Escape', async () => {
        const Host = () => {
            const [open, setOpen] = useState(false);
            return (
                <>
                    <button type="button" onClick={() => setOpen(true)}>
                        Open Preferences
                    </button>
                    <PreferencesDialog open={open} onClose={() => setOpen(false)} />
                </>
            );
        };
        render(<Host />);
        const opener = screen.getByRole('button', { name: 'Open Preferences' });
        opener.focus();
        fireEvent.click(opener);
        const dialog = await screen.findByRole('dialog');

        fireEvent.keyDown(dialog, { key: 'Escape' });

        await waitFor(() => {
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
            expect(opener).toHaveFocus();
        });
    });
});
