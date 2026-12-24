import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DevicePanelHeaderProvider } from '#/components/daw/DevicePanelHeader';

import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { fermenterStore, loadFermenterPatch } from '../../../stores/fermenterStore';
import { resolveFermenterPresetPatch } from '../../../useCases/fermenterPatchOperations';
import { FERMENTER_PRESETS } from '../../../useCases/fermenterQueries/helpers';
import { FermenterPanel } from '../FermenterPanel';

const commitFermenterPatchMock = vi.hoisted(() => vi.fn().mockResolvedValue(true));

vi.mock('../../../useCases/commitFermenterPatch', () => ({ commitFermenterPatch: commitFermenterPatchMock }));

const DEVICE_ID = 'fermenter-row';
const BASS_IDS = FERMENTER_PRESETS.filter((preset) => preset.category === 'bass').map((preset) => preset.id);

type Hosts = { preset: HTMLElement; actions: HTMLElement; tabs: HTMLElement };

function createHost(name: string): HTMLElement {
    const host = document.createElement('div');
    host.dataset.testid = name;
    document.body.append(host);
    return host;
}

/** The panel inside a window row, which is where its own window draws it. */
function renderInWindow(): Hosts {
    const hosts = { preset: createHost('preset'), actions: createHost('actions'), tabs: createHost('tabs') };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <DevicePanelHeaderProvider hosts={hosts}>
                <FermenterPanel deviceId={DEVICE_ID} />
            </DevicePanelHeaderProvider>
        </QueryClientProvider>
    );
    return hosts;
}

/** jsdom lays nothing out, so the width the panel measures is given to it. A window's borders take 2px. */
function setWindowWidth(width: number): void {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width - 2);
}

function button(name: string): HTMLElement {
    return screen.getByRole('button', { name });
}

function loadedNames(): string[] {
    return commitFermenterPatchMock.mock.calls.map(([input]) => input.patch.name);
}

function presetName(presetId: string | undefined): string {
    const patch = presetId === undefined ? null : resolveFermenterPresetPatch(presetId, []);
    if (!patch) {
        throw new Error(`Expected the factory preset ${String(presetId)}`);
    }
    return patch.name;
}

function modifyPatch(): void {
    act(() => loadFermenterPatch(DEVICE_ID, { ...DEFAULT_PATCH, oscLevel: 0.25 }));
}

describe('the Fermenter patch row', () => {
    beforeEach(() => {
        commitFermenterPatchMock.mockClear();
        window.localStorage.clear();
        fermenterStore.set({});
        // jsdom has no scrolling; opening the preset list scrolls it into view.
        Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        document.body.replaceChildren();
    });

    it("sits in the window's own row and tab row", () => {
        const hosts = renderInWindow();

        const preset = within(hosts.preset);
        const patch = within(preset.getByRole('group', { name: 'Current patch' }));
        for (const name of [
            'Previous preset',
            'Next preset',
            'Presets',
            'Open save preset dialog',
            'Reset patch to default',
            'Randomize patch',
        ]) {
            expect(patch.getByRole('button', { name })).toBeInTheDocument();
        }
        expect(patch.getByText(DEFAULT_PATCH.name)).toHaveAttribute('title', DEFAULT_PATCH.name);
        const compare = within(within(hosts.actions).getByRole('group', { name: 'Compare patches' }));
        expect(compare.getByRole('button', { name: 'Show patch A' })).toBeDisabled();
        expect(compare.getByRole('button', { name: 'Show patch B' })).toBeDisabled();
        expect(within(hosts.tabs).getByRole('tablist', { name: 'Fermenter sections' })).toBeInTheDocument();
        expect(screen.getAllByRole('button', { name: 'Next preset' })).toHaveLength(1);
    });

    it("steps both ways through the list's current category, open or closed", () => {
        renderInWindow();
        fireEvent.click(button('Presets'));
        fireEvent.click(button('Bass'));
        fireEvent.click(button('Close presets'));

        fireEvent.click(button('Next preset'));
        fireEvent.click(button('Next preset'));
        fireEvent.click(button('Previous preset'));
        fireEvent.click(button('Previous preset'));

        expect(loadedNames()).toEqual(
            [BASS_IDS[0], BASS_IDS[1], BASS_IDS[0], BASS_IDS.at(-1)].map((presetId) => presetName(presetId))
        );
    });

    it('disables both steps when the search matches nothing', () => {
        renderInWindow();
        fireEvent.click(button('Presets'));

        fireEvent.change(screen.getByRole('textbox', { name: 'Search presets' }), { target: { value: 'zzzz' } });

        expect(button('Previous preset')).toBeDisabled();
        expect(button('Next preset')).toBeDisabled();
    });

    describe('saving', () => {
        function openNameField(): HTMLElement {
            fireEvent.click(button('Open save preset dialog'));
            return screen.getByRole('textbox', { name: 'Preset name' });
        }

        function savedPatches(): string {
            return window.localStorage.getItem('fermenter-user-patches') ?? '';
        }

        it("opens the name field in the preset slot's place, with the patch's name filled in", () => {
            const hosts = renderInWindow();
            act(() => loadFermenterPatch(DEVICE_ID, { ...DEFAULT_PATCH, name: 'Rye' }));

            const field = openNameField();

            expect(within(hosts.preset).getByRole('textbox')).toBe(field);
            expect(field).toHaveValue('Rye');
            expect(field).toHaveFocus();
            expect(screen.queryByRole('button', { name: 'Next preset' })).not.toBeInTheDocument();
        });

        it('cancels on Escape, claims the key press, and returns focus to the save key', () => {
            renderInWindow();
            const field = openNameField();

            const unclaimed = fireEvent.keyDown(field, { key: 'Escape' });

            expect(unclaimed).toBe(false);
            expect(screen.queryByRole('textbox', { name: 'Preset name' })).not.toBeInTheDocument();
            expect(button('Open save preset dialog')).toHaveFocus();
            expect(savedPatches()).toBe('');
        });

        it.each([{ isComposing: true }, { keyCode: 229 }])(
            'leaves an Escape or Enter of a text composition to the field (%o)',
            (composing) => {
                renderInWindow();
                const field = openNameField();
                fireEvent.change(field, { target: { value: 'ね' } });

                const escapeUnclaimed = fireEvent.keyDown(field, { key: 'Escape', ...composing });
                fireEvent.keyDown(field, { key: 'Enter', ...composing });

                expect(escapeUnclaimed).toBe(true);
                expect(field).toBeInTheDocument();
                expect(field).toHaveFocus();
                expect(savedPatches()).toBe('');
            }
        );

        it('claims the Enter that saves, so it cannot also press the key focus returns to', () => {
            renderInWindow();
            const field = openNameField();
            fireEvent.change(field, { target: { value: 'My rye' } });

            const unclaimed = fireEvent.keyDown(field, { key: 'Enter' });

            expect(unclaimed).toBe(false);
        });

        it.each(['Enter', 'the save key'])('saves with %s and returns focus to the save key', (route) => {
            renderInWindow();
            const field = openNameField();
            fireEvent.change(field, { target: { value: 'My rye' } });

            if (route === 'Enter') {
                fireEvent.keyDown(field, { key: 'Enter' });
            } else {
                fireEvent.click(button('Save preset'));
            }

            expect(savedPatches()).toContain('My rye');
            expect(screen.queryByRole('textbox', { name: 'Preset name' })).not.toBeInTheDocument();
            expect(button('Open save preset dialog')).toHaveFocus();
        });
    });

    describe('the Modified state', () => {
        it.each([900, 1200])('is written out after the keys in a %ipx window', (width) => {
            setWindowWidth(width);
            const hosts = renderInWindow();

            modifyPatch();

            expect(within(hosts.preset).getByText('Modified')).not.toHaveClass('sr-only');
            expect(within(hosts.preset).getByTitle(DEFAULT_PATCH.name)).toHaveTextContent(DEFAULT_PATCH.name);
        });

        it.each([899, 660, 480])('says Modified once, and leaves the name itself alone, in a %ipx window', (width) => {
            setWindowWidth(width);
            const hosts = renderInWindow();
            expect(screen.queryByText('Modified')).not.toBeInTheDocument();

            modifyPatch();

            expect(within(hosts.preset).getByText('Modified')).toHaveClass('sr-only');
            // The slot's name is a live region, so a mark written into it would be read out beside "Modified".
            const slotName = within(hosts.preset).getByTitle(DEFAULT_PATCH.name);
            expect(slotName).toHaveAttribute('aria-live', 'polite');
            expect(slotName.textContent).toBe(DEFAULT_PATCH.name);
        });
    });

    describe('the voice count and meters', () => {
        function editor(): HTMLElement {
            return screen.getByRole('region', { name: 'Fermenter editor controls' });
        }

        it.each([640, 1200])('end the tab row in a %ipx window', (width) => {
            setWindowWidth(width);
            const hosts = renderInWindow();

            expect(within(hosts.tabs).getByRole('meter', { name: 'Right output level' })).toBeInTheDocument();
            expect(within(hosts.tabs).getByText('Voices unavailable')).toBeInTheDocument();
            expect(screen.getAllByRole('meter', { name: 'Right output level' })).toHaveLength(1);
            expect(screen.getAllByText('Voices unavailable')).toHaveLength(1);
        });

        it.each([639, 320])('open the scrolling content in a %ipx window', (width) => {
            setWindowWidth(width);
            const hosts = renderInWindow();

            expect(within(editor()).getByRole('meter', { name: 'Right output level' })).toBeInTheDocument();
            expect(within(editor()).getByText('Voices unavailable')).toBeInTheDocument();
            expect(within(hosts.tabs).queryByRole('meter')).not.toBeInTheDocument();
            expect(screen.getAllByRole('meter', { name: 'Right output level' })).toHaveLength(1);
            expect(screen.getAllByText('Voices unavailable')).toHaveLength(1);
        });
    });
});
