import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DevicePanelHeaderProvider } from '#/components/daw/DevicePanelHeader';
import { TooltipProvider } from '#/components/ui/tooltip';

import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { fermenterStore, loadFermenterPatch } from '../../../stores/fermenterStore';
import { resolveFermenterPresetPatch } from '../../../useCases/fermenterPatchOperations';
import { FERMENTER_PRESETS } from '../../../useCases/fermenterQueries/helpers';
import { FermenterPanel } from '../FermenterPanel';

const commitFermenterPatchMock = vi.hoisted(() => vi.fn().mockResolvedValue(true));

vi.mock('../../../useCases/commitFermenterPatch', () => ({ commitFermenterPatch: commitFermenterPatchMock }));

/** jsdom resizes nothing, so a test fires the observers that are watching something. */
class FireableResizeObserver implements ResizeObserver {
    static readonly all = new Set<FireableResizeObserver>();
    readonly targets = new Set<Element>();

    constructor(private readonly callback: ResizeObserverCallback) {
        FireableResizeObserver.all.add(this);
    }

    observe(target: Element): void {
        this.targets.add(target);
    }

    unobserve(target: Element): void {
        this.targets.delete(target);
    }

    disconnect(): void {
        this.targets.clear();
    }

    static fire(): void {
        for (const observer of FireableResizeObserver.all) {
            if (observer.targets.size > 0) {
                observer.callback([], observer);
            }
        }
    }
}

/**
 * Holds Enter down on whatever has focus, as a browser does: each repeat goes to the element focused by then,
 * and an unclaimed one on a key clicks it.
 */
function holdEnter(): void {
    for (let press = 0; press < 4; press += 1) {
        const focused = document.activeElement ?? document.body;
        const unclaimed = fireEvent.keyDown(focused, { key: 'Enter', repeat: press > 0 });
        if (unclaimed && focused instanceof HTMLButtonElement) {
            fireEvent.click(focused);
        }
    }
}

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
            <TooltipProvider>
                <DevicePanelHeaderProvider hosts={hosts}>
                    <FermenterPanel deviceId={DEVICE_ID} />
                </DevicePanelHeaderProvider>
            </TooltipProvider>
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
        expect(compare.getByRole('button', { name: 'Show patch A' })).toHaveAttribute('aria-disabled', 'true');
        expect(compare.getByRole('button', { name: 'Show patch B' })).toHaveAttribute('aria-disabled', 'true');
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

    it('refuses both steps, and says why, while the search matches nothing and the list is open or closed', () => {
        renderInWindow();
        fireEvent.click(button('Presets'));
        const search = screen.getByRole('textbox', { name: 'Search presets' });
        fireEvent.change(search, { target: { value: 'zzzz' } });

        const expectRefused = (): void => {
            for (const name of ['Previous preset', 'Next preset']) {
                const key = button(name);
                expect(key).not.toHaveAttribute('disabled');
                expect(key).toHaveAttribute('aria-disabled', 'true');
                expect(key).toHaveAccessibleDescription("No presets match the list's filter.");
                act(() => key.focus());
                expect(key).toHaveFocus();
                fireEvent.click(key);
            }
            expect(commitFermenterPatchMock).not.toHaveBeenCalled();
        };
        expectRefused();
        fireEvent.click(button('Close presets'));
        expectRefused();
    });

    it.each(['Previous preset', 'Next preset'])('keeps focus on %s when a preset matches the search again', (name) => {
        renderInWindow();
        fireEvent.click(button('Presets'));
        const search = screen.getByRole('textbox', { name: 'Search presets' });
        fireEvent.change(search, { target: { value: 'zzzz' } });
        const key = button(name);
        act(() => key.focus());

        fireEvent.change(search, { target: { value: '' } });

        expect(key).toHaveFocus();
        expect(key).not.toHaveAttribute('aria-disabled');
        expect(key).not.toHaveAccessibleDescription();
    });

    it("keeps the list's category and tag after it is closed and opened again", () => {
        renderInWindow();
        fireEvent.click(button('Presets'));
        fireEvent.click(button('Bass'));
        // Every factory preset carries this tag, so the bass presets offer it.
        fireEvent.click(button('fermenter'));
        fireEvent.click(button('Close presets'));

        fireEvent.click(button('Presets'));

        expect(button('Bass')).toHaveAttribute('aria-pressed', 'true');
        expect(button('fermenter')).toHaveAttribute('aria-pressed', 'true');
    });

    it('puts the Close key between the search field and the category keys in Tab order', () => {
        renderInWindow();
        fireEvent.click(button('Presets'));
        const bench = screen.getByRole('complementary', { name: 'Preset bench' });

        // jsdom has no Tab. With no positive tabindex, Tab visits the tabbable elements in document order.
        const stops = Array.from(bench.querySelectorAll<HTMLElement>('input, button, [tabindex]')).filter(
            (element) => element.tabIndex >= 0
        );

        expect(stops.every((element) => element.tabIndex === 0)).toBe(true);
        expect(stops.slice(0, 3)).toEqual([
            screen.getByRole('textbox', { name: 'Search presets' }),
            button('Close presets'),
            within(bench).getByRole('button', { name: 'All' }),
        ]);
    });

    it('says which of A and B is on', () => {
        renderInWindow();
        fireEvent.click(button('Next preset'));
        expect(button('Show patch B')).toHaveAttribute('aria-pressed', 'true');
        expect(button('Show patch A')).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(button('Show patch A'));

        expect(button('Show patch A')).toHaveAttribute('aria-pressed', 'true');
        expect(button('Show patch B')).toHaveAttribute('aria-pressed', 'false');
    });

    describe('Escape with the preset list open', () => {
        function openList(): void {
            fireEvent.click(button('Presets'));
            expect(button('Presets')).toHaveAttribute('aria-expanded', 'true');
        }

        /** Presses Escape on the element; false means the panel claimed it from the window round it. */
        function pressEscape(element: HTMLElement): boolean {
            element.focus();
            return fireEvent.keyDown(element, { key: 'Escape' });
        }

        it.each([
            ['the Presets key', () => button('Presets')],
            ['a tab', () => screen.getByRole('tab', { name: 'Oscillator' })],
            ['a macro knob', () => screen.getByRole('slider', { name: /^Brightness$/ })],
        ])('closes the list from %s and puts the focus on the Presets key', (_from, element) => {
            renderInWindow();
            openList();

            const unclaimed = pressEscape(element());

            expect(unclaimed).toBe(false);
            expect(button('Presets')).toHaveAttribute('aria-expanded', 'false');
            expect(button('Presets')).toHaveFocus();
        });

        it('closes only the name field from the name field', () => {
            renderInWindow();
            openList();
            fireEvent.click(button('Open save preset dialog'));

            const unclaimed = pressEscape(screen.getByRole('textbox', { name: 'Preset name' }));

            expect(unclaimed).toBe(false);
            expect(screen.queryByRole('textbox', { name: 'Preset name' })).toBeNull();
            expect(button('Presets')).toHaveAttribute('aria-expanded', 'true');
        });

        it('leaves the list open for an Escape something in the panel has already claimed', () => {
            renderInWindow();
            openList();
            const claim = (event: KeyboardEvent): void => event.preventDefault();
            window.addEventListener('keydown', claim, true);

            pressEscape(button('Presets'));
            window.removeEventListener('keydown', claim, true);

            expect(button('Presets')).toHaveAttribute('aria-expanded', 'true');
        });

        it('leaves it to the window once the list is closed', () => {
            renderInWindow();

            const unclaimed = pressEscape(button('Presets'));

            expect(unclaimed).toBe(true);
            expect(button('Presets')).toHaveAttribute('aria-expanded', 'false');
        });
    });

    it.each(['Reset patch to default', 'Randomize patch'])('runs "%s" once however long Enter is held', (name) => {
        renderInWindow();
        button(name).focus();

        holdEnter();

        expect(commitFermenterPatchMock).toHaveBeenCalledOnce();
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

        function storedNames(): string[] {
            const stored: Array<{ name: string }> = JSON.parse(savedPatches() || '[]');
            return stored.map((patch) => patch.name);
        }

        function pressToSave(route: string, field: HTMLElement): void {
            if (route === 'Enter') {
                fireEvent.keyDown(field, { key: 'Enter' });
            } else {
                fireEvent.click(button('Save preset'));
            }
        }

        it.each(['Enter', 'the save key'])('stores one patch for one press of %s', (route) => {
            renderInWindow();
            const field = openNameField();
            fireEvent.change(field, { target: { value: 'My rye' } });

            pressToSave(route, field);

            expect(storedNames()).toEqual(['My rye']);
        });

        it.each(['the name field', 'the save key'])(
            'stores one patch and closes the field while Enter is held on %s',
            (start) => {
                renderInWindow();
                const field = openNameField();
                fireEvent.change(field, { target: { value: 'My rye' } });
                if (start === 'the save key') {
                    button('Save preset').focus();
                }

                holdEnter();

                expect(storedNames()).toEqual(['My rye']);
                expect(screen.queryByRole('textbox', { name: 'Preset name' })).not.toBeInTheDocument();
            }
        );

        it('only opens the field while Enter is held on the closed save key', () => {
            renderInWindow();
            act(() => loadFermenterPatch(DEVICE_ID, { ...DEFAULT_PATCH, name: 'Rye' }));
            button('Open save preset dialog').focus();

            holdEnter();

            expect(screen.getByRole('textbox', { name: 'Preset name' })).toHaveValue('Rye');
            expect(storedNames()).toEqual([]);
        });

        it('leaves the preset list closed while Enter is held on its close key', () => {
            renderInWindow();
            fireEvent.click(button('Presets'));
            button('Close presets').focus();

            holdEnter();

            expect(button('Presets')).toHaveAttribute('aria-expanded', 'false');
        });

        it.each(['Enter', 'the save key'])('keeps the field and its text when %s cannot store the patch', (route) => {
            renderInWindow();
            const field = openNameField();
            fireEvent.change(field, { target: { value: 'My rye' } });
            const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
                throw new Error('storage is full');
            });

            pressToSave(route, field);

            expect(refuse).toHaveBeenCalled();
            expect(screen.getByRole('textbox', { name: 'Preset name' })).toBe(field);
            expect(field).toHaveValue('My rye');
        });

        it.each(['', '   '])('stores nothing and keeps the field open for the name "%s"', (name) => {
            renderInWindow();
            const field = openNameField();
            fireEvent.change(field, { target: { value: name } });

            pressToSave('Enter', field);
            pressToSave('the save key', field);

            expect(storedNames()).toEqual([]);
            expect(screen.getByRole('textbox', { name: 'Preset name' })).toBe(field);
        });

        it('keeps the same field, its text and its focus while the window is resized', () => {
            FireableResizeObserver.all.clear();
            vi.stubGlobal('ResizeObserver', FireableResizeObserver);
            setWindowWidth(1200);
            const hosts = renderInWindow();
            const field = openNameField();
            fireEvent.change(field, { target: { value: 'Half typed' } });

            for (const width of [899, 639, 320, 641, 900, 1200]) {
                setWindowWidth(width);
                act(() => FireableResizeObserver.fire());

                expect(screen.getByRole('textbox', { name: 'Preset name' })).toBe(field);
                expect(field).toHaveValue('Half typed');
                expect(field).toHaveFocus();
                const inTabRow = within(hosts.tabs).queryAllByRole('meter', { name: 'Right output level' });
                expect(inTabRow).toHaveLength(width < 640 ? 0 : 1);
                expect(screen.getAllByRole('meter', { name: 'Right output level' })).toHaveLength(1);
            }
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

            const modified = within(hosts.preset).getByText('Modified');
            expect(modified).not.toHaveClass('sr-only');
            expect(modified.closest('[aria-hidden]')).toBeNull();
            expect(within(hosts.preset).getByTitle(DEFAULT_PATCH.name)).toHaveTextContent(DEFAULT_PATCH.name);
        });

        it.each([899, 660, 480])('says Modified once, and leaves the name itself alone, in a %ipx window', (width) => {
            setWindowWidth(width);
            const hosts = renderInWindow();
            expect(screen.queryByText('Modified')).not.toBeInTheDocument();

            modifyPatch();

            const modified = within(hosts.preset).getByText('Modified');
            expect(modified).toHaveClass('sr-only');
            expect(modified.closest('[aria-hidden]')).toBeNull();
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
