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

/** The panel inside a device window, whose row and tab slot it draws into. */
function renderInWindow(): Hosts {
    const hosts = { preset: createHost('preset'), actions: createHost('actions'), tabs: createHost('tabs') };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <DevicePanelHeaderProvider hosts={hosts}>
                <div role="dialog" aria-label="Fermenter">
                    <FermenterPanel deviceId={DEVICE_ID} />
                </div>
            </DevicePanelHeaderProvider>
        </QueryClientProvider>
    );
    return hosts;
}

const windowSize = { width: 0, height: 0 };
const resizeCallbacks = new Map<ResizeObserver, ResizeObserverCallback>();

class ControlledResizeObserver implements ResizeObserver {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(): void {
        resizeCallbacks.set(this, this.callback);
    }
    unobserve(): void {}
    disconnect(): void {
        resizeCallbacks.delete(this);
    }
}

/** jsdom lays nothing out, so the size the panel measures is given to it, and the observers are told. */
function setWindowSize(width: number, height = 656): void {
    Object.assign(windowSize, { width, height });
    act(() => {
        for (const [observer, callback] of resizeCallbacks) {
            callback([], observer);
        }
    });
}

function editor(): HTMLElement {
    return screen.getByRole('region', { name: 'Fermenter editor controls' });
}

function tab(name: string): HTMLElement {
    return screen.getByRole('tab', { name });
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
        Object.assign(windowSize, { width: 0, height: 0 });
        resizeCallbacks.clear();
        vi.stubGlobal('ResizeObserver', ControlledResizeObserver);
        vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => windowSize.width);
        vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => windowSize.height);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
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
            setWindowSize(width);
            const hosts = renderInWindow();

            modifyPatch();

            expect(within(hosts.preset).getByText('Modified')).not.toHaveClass('sr-only');
            expect(within(hosts.preset).getByTitle(DEFAULT_PATCH.name)).toHaveTextContent(DEFAULT_PATCH.name);
        });

        it.each([899, 660, 480])('marks the preset slot and stays readable in a %ipx window', (width) => {
            setWindowSize(width);
            const hosts = renderInWindow();
            expect(screen.queryByText('Modified')).not.toBeInTheDocument();

            modifyPatch();

            expect(within(hosts.preset).getByText('Modified')).toHaveClass('sr-only');
            expect(within(hosts.preset).getByTitle(`* ${DEFAULT_PATCH.name}`)).toBeInTheDocument();
        });
    });

    describe('the tab row', () => {
        function tabList(): HTMLElement {
            return screen.getByRole('tablist', { name: 'Fermenter sections' });
        }

        function follows(first: HTMLElement, second: HTMLElement): boolean {
            return Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
        }

        it('opens the scrolling content of a 239px window and leaves the tab slot empty', () => {
            setWindowSize(1200, 239);
            const hosts = renderInWindow();

            expect(within(editor()).getByRole('tablist')).toBe(tabList());
            expect(editor().firstElementChild).toContainElement(tabList());
            expect(hosts.tabs).toBeEmptyDOMElement();
        });

        it("stays in the window's tab slot from 240px up", () => {
            setWindowSize(1200, 240);
            const hosts = renderInWindow();

            expect(within(hosts.tabs).getByRole('tablist')).toBe(tabList());
            expect(within(editor()).queryByRole('tablist')).not.toBeInTheDocument();
        });

        it('comes before the readouts, and they before the content, in a narrow and low window', () => {
            setWindowSize(320, 160);
            renderInWindow();

            const meter = within(editor()).getByRole('meter', { name: 'Right output level' });

            expect(follows(tabList(), meter)).toBe(true);
            expect(follows(meter, screen.getByRole('tabpanel'))).toBe(true);
        });

        it('keeps the chosen tab, the scroll and the open list as the window crosses 240px both ways', () => {
            const hosts = renderInWindow();
            fireEvent.click(tab('Filter'));
            fireEvent.click(button('Presets'));
            const search = screen.getByRole('textbox', { name: 'Search presets' });
            fireEvent.change(search, { target: { value: 'rye' } });
            const scroller = editor();
            scroller.scrollTop = 40;

            for (const height of [239, 240]) {
                setWindowSize(1200, height);

                expect(tab('Filter')).toHaveAttribute('aria-selected', 'true');
                expect(screen.getAllByRole('tablist')).toHaveLength(1);
                expect(editor()).toBe(scroller);
                expect(scroller.scrollTop).toBe(40);
                expect(screen.getByRole('textbox', { name: 'Search presets' })).toBe(search);
                expect(search).toHaveValue('rye');
            }
            expect(within(hosts.tabs).getByRole('tablist')).toBeInTheDocument();
        });

        it('keeps focus on a tab when the window shrinks past 240px and grows again', () => {
            renderInWindow();
            fireEvent.click(tab('Filter'));
            act(() => tab('Filter').focus());

            setWindowSize(1200, 239);
            expect(within(editor()).getByRole('tab', { name: 'Filter' })).toHaveFocus();

            setWindowSize(1200, 240);
            expect(tab('Filter')).toHaveFocus();
            expect(within(editor()).queryByRole('tab')).not.toBeInTheDocument();
        });

        it('stays where it is drawn without a window, whatever the size', () => {
            Object.assign(windowSize, { width: 100, height: 100 });
            const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

            render(
                <QueryClientProvider client={client}>
                    <FermenterPanel deviceId={DEVICE_ID} />
                </QueryClientProvider>
            );

            expect(within(editor()).queryByRole('tablist')).not.toBeInTheDocument();
            expect(tabList()).toBeInTheDocument();
        });
    });

    describe('the voice count and meters', () => {
        it.each([640, 1200])('end the tab row in a %ipx window', (width) => {
            setWindowSize(width);
            const hosts = renderInWindow();

            expect(within(hosts.tabs).getByRole('meter', { name: 'Right output level' })).toBeInTheDocument();
            expect(within(hosts.tabs).getByText('Voices unavailable')).toBeInTheDocument();
            expect(screen.getAllByRole('meter', { name: 'Right output level' })).toHaveLength(1);
            expect(screen.getAllByText('Voices unavailable')).toHaveLength(1);
        });

        it.each([639, 320])('open the scrolling content in a %ipx window', (width) => {
            setWindowSize(width);
            const hosts = renderInWindow();

            expect(within(editor()).getByRole('meter', { name: 'Right output level' })).toBeInTheDocument();
            expect(within(editor()).getByText('Voices unavailable')).toBeInTheDocument();
            expect(within(hosts.tabs).queryByRole('meter')).not.toBeInTheDocument();
            expect(screen.getAllByRole('meter', { name: 'Right output level' })).toHaveLength(1);
            expect(screen.getAllByText('Voices unavailable')).toHaveLength(1);
        });
    });
});
