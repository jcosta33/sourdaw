import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest';

import { DevicePanelHeaderProvider } from '#/components/daw/DevicePanelHeader';

import { DEFAULT_PATCH, MACRO_LABELS } from '../../../models/FermenterPatch';
import { acquireFermenterTelemetry } from '../../../stores/fermenterTelemetryStore';
import { FermenterPanel, randomizePatch } from '../FermenterPanel';

const presetBrowserMock = vi.hoisted(() =>
    vi.fn(
        ({
            userPatches,
            onLoadPreset,
            closeKey,
        }: {
            userPatches: Array<{ id: string; name: string; patch?: unknown }>;
            onLoadPreset: (presetId: string) => void;
            closeKey?: import('react').ReactNode;
        }) => (
            <div data-testid="preset-browser">
                {JSON.stringify(userPatches)}
                <input aria-label="Stand-in preset search" />
                {closeKey}
                <button type="button" onClick={() => onLoadPreset('fermenter-init')}>
                    Load Init
                </button>
                <button type="button" onClick={() => onLoadPreset('fermenter-sub-bass')}>
                    Load Sub Bass
                </button>
                <button type="button" onClick={() => onLoadPreset('nonexistent-preset')}>
                    Load Missing
                </button>
            </div>
        )
    )
);
/**
 * Functional knob mock: renders a clickable button addressed by `paramId` that
 * invokes the real `onChange` prop the panel wired up. This lets tests verify the
 * per-section param routing (onParam('oscLevel', v) etc.) without the real
 * pointer-drag machinery. A fixed increment is emitted so the routed value is
 * deterministic and assertable.
 */
const midiLearnRotaryKnobMock = vi.hoisted(() =>
    vi.fn(({ value, onChange, paramId }: { value: number; onChange: (v: number) => void; paramId?: string }) => (
        <button
            type="button"
            data-testid="midi-learn-knob"
            data-paramid={paramId}
            data-value={value}
            onClick={() => onChange(value + 1)}
        >
            knob
        </button>
    ))
);
const setFermenterParamWithAudioMock = vi.hoisted(() => vi.fn());
const selectFermenterFilterChoiceMock = vi.hoisted(() => vi.fn());
const selectFermenterOscillatorEngineMock = vi.hoisted(() => vi.fn());
const loadUserPatchesMock = vi.hoisted(() => vi.fn());
const loadFermenterPatchWithAudioMock = vi.hoisted(() => vi.fn());
const commitFermenterPatchMock = vi.hoisted(() => vi.fn().mockResolvedValue(true));
const storeState = vi.hoisted<{ value: unknown }>(() => ({ value: null }));

vi.mock('#/infra/store/useStoreSelector', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/store/useStoreSelector')>();
    const { fermenterTelemetry } = await import('../../../stores/fermenterTelemetryStore');
    return {
        useStoreSelector: (
            store: unknown,
            selector: (state: unknown) => unknown,
            equality?: (a: unknown, b: unknown) => boolean
        ) =>
            actual.useStoreSelector(
                fermenterTelemetry,
                (state) => selector(store === fermenterTelemetry ? state : storeState.value),
                equality
            ),
    };
});

// The Spectrum tab asks the engine for its sample rate and the device's output, and no engine is composed here.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioSampleRate: () => 48_000,
    isEngineAudioAvailable: () => true,
    getDeviceOutputNode: () => null,
}));

vi.mock('../../components/PresetBrowser', () => ({
    PresetBrowser: presetBrowserMock,
}));

vi.mock('#/modules/ControlSurface/presentations/views', () => ({
    MidiLearnRotaryKnob: midiLearnRotaryKnobMock,
}));

vi.mock('../../../useCases/user-patches/load-user-patches', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../useCases/user-patches/load-user-patches')>();
    loadUserPatchesMock.mockImplementation(actual.loadUserPatches);
    return { loadUserPatches: loadUserPatchesMock };
});

vi.mock('../../../useCases/fermenterParamBridge/loadFermenterPatchWithAudio', () => ({
    loadFermenterPatchWithAudio: loadFermenterPatchWithAudioMock,
}));

vi.mock('../../../useCases/commitFermenterPatch', () => ({
    commitFermenterPatch: commitFermenterPatchMock,
}));

vi.mock('../../../useCases/fermenterParamBridge/setFermenterParamWithAudio', () => ({
    setFermenterParamWithAudio: setFermenterParamWithAudioMock,
}));

vi.mock('../../../useCases/selectFermenterFilterChoice', () => ({
    selectFermenterFilterChoice: selectFermenterFilterChoiceMock,
}));

vi.mock('../../../useCases/selectFermenterOscillatorEngine', () => ({
    selectFermenterOscillatorEngine: selectFermenterOscillatorEngineMock,
}));

function makeState(overrides: Record<string, unknown> = {}) {
    return {
        'fermenter-1': {
            patch: { ...DEFAULT_PATCH, ...overrides },
            activeVoices: 3,
            uiLevel: 1,
            ...overrides,
        },
    };
}

function renderPanel(deviceId = 'fermenter-1') {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
        <QueryClientProvider client={client}>
            <FermenterPanel deviceId={deviceId} />
        </QueryClientProvider>
    );
}

/** Draws the panel into a window's tab row, under the name the window gives that row, and returns the row. */
function renderPanelWithTabRow(): HTMLElement {
    const hosts = {
        preset: document.createElement('div'),
        actions: document.createElement('div'),
        tabs: document.createElement('div'),
    };
    hosts.tabs.dataset.testid = 'floating-device-panel-tabs';
    document.body.append(hosts.preset, hosts.actions, hosts.tabs);
    onTestFinished(() => {
        for (const host of Object.values(hosts)) {
            host.remove();
        }
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <DevicePanelHeaderProvider hosts={hosts}>
                <FermenterPanel deviceId="fermenter-1" />
            </DevicePanelHeaderProvider>
        </QueryClientProvider>
    );
    return screen.getByTestId('floating-device-panel-tabs');
}

function renderSameAndDistinctPanels() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
        <QueryClientProvider client={client}>
            <FermenterPanel deviceId="fermenter-1" />
            <FermenterPanel deviceId="fermenter-1" />
            <FermenterPanel deviceId="fermenter-2" />
        </QueryClientProvider>
    );
}

/** Click the functional knob mock whose data-paramid matches, emitting value+1. */
function clickKnobByParamId(paramId: string): void {
    const knobs = screen.getAllByTestId('midi-learn-knob');
    const target = knobs.find((k) => k.getAttribute('data-paramid') === paramId);
    expect(target, `no knob with paramId="${paramId}" rendered`).toBeTruthy();
    fireEvent.click(target!);
}

/** Assert the panel routed a knob change to setFermenterParamWithAudio. */
function expectRouted(key: string, emittedValue: number): void {
    const call = setFermenterParamWithAudioMock.mock.calls.find(([, k]) => k === key);
    expect(call, `param "${key}" was not routed to the device`).toBeTruthy();
    expect(call![0]).toBe('fermenter-1');
    expect(call![2]).toBe(emittedValue);
}

describe('FermenterPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        window.localStorage.clear();
        storeState.value = makeState();
        // jsdom has no scrolling; opening the preset list scrolls it into view.
        Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    });

    describe('randomizePatch', () => {
        it('produces a patch with randomized engine, waveform, and filter values within valid ranges', () => {
            const patch = randomizePatch();
            expect(patch.oscEngine).toBeGreaterThanOrEqual(0);
            expect(patch.oscEngine).toBeLessThanOrEqual(6);
            expect(patch.oscWaveform).toBeGreaterThanOrEqual(0);
            expect(patch.oscWaveform).toBeLessThanOrEqual(3);
            expect(patch.filterCutoff).toBeGreaterThanOrEqual(200);
            expect(patch.filterCutoff).toBeLessThanOrEqual(12000);
            expect(patch.macros).toHaveLength(8);
            expect(patch.name).toBe('Random');
        });

        it('keeps amp envelope values within their constrained ranges', () => {
            const patch = randomizePatch();
            expect(patch.ampAttack).toBeGreaterThanOrEqual(0.001);
            expect(patch.ampAttack).toBeLessThanOrEqual(0.5);
            expect(patch.ampSustain).toBeGreaterThanOrEqual(0);
            expect(patch.ampSustain).toBeLessThanOrEqual(1);
            expect(patch.ampRelease).toBeGreaterThanOrEqual(0.05);
            expect(patch.ampRelease).toBeLessThanOrEqual(2);
        });
    });

    describe('section navigation', () => {
        it('shows oscillator engine and waveform controls by default', () => {
            renderPanel();
            const panel = screen.getByRole('tabpanel', { name: 'Oscillator' });
            expect(within(panel).getByRole('group', { name: 'Oscillator engine' })).toBeInTheDocument();
            expect(within(panel).getByRole('group', { name: 'Oscillator waveform' })).toBeInTheDocument();
        });

        it('shows the project patch selected layer in the oscillator context', () => {
            storeState.value = makeState({ activeLayer: 1, numLayers: 1 });
            renderPanel();
            const layerTwo = within(screen.getByRole('group', { name: 'Layer' })).getByRole('button', {
                name: 'Layer 2',
            });
            expect(layerTwo).toHaveAttribute('aria-pressed', 'true');
            expect(layerTwo).toHaveAttribute('aria-disabled', 'true');
            expect(screen.getByText('Patch settings may differ from individual layers')).toBeInTheDocument();
        });

        it('presses and names the layer the engine edits for a fractional activeLayer', () => {
            storeState.value = makeState({ numLayers: 2, activeLayer: 1.7 });
            const { container } = renderPanel();

            const rowKeys = within(screen.getByRole('group', { name: 'Layer' }));
            expect(rowKeys.getByRole('button', { name: 'Layer 2' })).toHaveAttribute('aria-pressed', 'true');
            const display = container.querySelector<HTMLElement>('[data-oscillator-display]');
            expect(within(display!).getByText('Layer 2')).toBeInTheDocument();

            fireEvent.click(screen.getByRole('tab', { name: 'Layers' }));
            const stack = within(screen.getByRole('tabpanel', { name: 'Layers' }));
            expect(stack.getByRole('button', { name: /^Layer 2/u })).toHaveAttribute('aria-pressed', 'true');
        });

        it('fills the Layers tab with the chosen layer’s picture, which has no keys', () => {
            storeState.value = makeState({ numLayers: 2, activeLayer: 1 });
            renderPanel();
            fireEvent.click(screen.getByRole('tab', { name: 'Layers' }));
            const panel = screen.getByRole('tabpanel', { name: 'Layers' });
            const display = panel.querySelector<HTMLElement>('[data-oscillator-display]');

            expect(within(display!).getByText('Layer 2')).toBeInTheDocument();
            expect(within(display!).queryByRole('button')).not.toBeInTheDocument();
            expect(panel).toHaveClass('flex', 'flex-1', 'flex-col');
        });

        it('shows the filter controls when the Filter tab is clicked', () => {
            renderPanel();
            // The SectionNav "Filter" tab — use getAllByRole since "filter" may match chips too.
            const filterTabs = screen.getAllByRole('tab', { name: /^Filter$/ });
            fireEvent.click(filterTabs[0]!);
            expect(within(screen.getByRole('tabpanel', { name: 'Filter' })).getByText('Filter')).toBeInTheDocument();
        });

        it('connects the selected tab to its named section panel', () => {
            renderPanel();
            const filterTab = screen.getAllByRole('tab', { name: /^Filter$/ })[0]!;
            const oscillatorTab = screen.getByRole('tab', { name: /^Oscillator$/ });
            fireEvent.click(filterTab);

            const panel = screen.getByRole('tabpanel', { name: 'Filter' });
            expect(panel.id).not.toBe('');
            expect(filterTab).toHaveAttribute('aria-controls', panel.id);
            expect(panel).toHaveAttribute('aria-labelledby', filterTab.id);
            expect(filterTab).toHaveAttribute('aria-selected', 'true');
            expect(filterTab).toHaveAttribute('tabindex', '0');
            expect(oscillatorTab).toHaveAttribute('aria-selected', 'false');
            expect(oscillatorTab).toHaveAttribute('tabindex', '-1');
        });

        it('scopes tab and panel relationships across same and distinct device instances', () => {
            renderSameAndDistinctPanels();

            const tablists = screen.getAllByRole('tablist', { name: 'Fermenter sections' });
            const panels = screen.getAllByRole('tabpanel');
            const panelIds = panels.map((panel) => panel.id);
            expect(new Set(panelIds).size).toBe(3);

            for (const tablist of tablists) {
                const oscillator = within(tablist).getByRole('tab', { name: 'Oscillator' });
                const panel = panels.find((candidate) => candidate.id === oscillator.getAttribute('aria-controls'));
                expect(panel).toBeDefined();
                expect(panel).toHaveAttribute('aria-labelledby', oscillator.id);
            }

            fireEvent.click(within(tablists[1]!).getByRole('tab', { name: 'Layers' }));
            expect(panels[0]).toHaveAccessibleName('Oscillator');
            expect(panels[1]).toHaveAccessibleName('Layers');
            expect(panels[2]).toHaveAccessibleName('Oscillator');
        });

        it('shows the envelope controls when the Envelopes tab is clicked', () => {
            renderPanel();
            fireEvent.click(screen.getByRole('tab', { name: /envelopes/i }));
            expect(
                within(screen.getByRole('tabpanel', { name: 'Envelopes' })).getByRole('button', { name: 'Amp' })
            ).toBeInTheDocument();
        });

        it('shows the modulation controls when the Modulation tab is clicked', () => {
            renderPanel();
            fireEvent.click(screen.getByRole('tab', { name: /modulation/i }));
            const panel = within(screen.getByRole('tabpanel', { name: 'Modulation' }));
            expect(panel.getByRole('img', { name: /^Contour:/u })).toBeInTheDocument();
            expect(
                within(panel.getByRole('group', { name: 'Contour' })).getByTestId('midi-learn-knob')
            ).toHaveAttribute('data-paramid', 'msegToFilter');
        });

        it('shows the effect controls when the Effects tab is clicked', () => {
            renderPanel();
            fireEvent.click(screen.getByRole('tab', { name: /effects/i }));
            expect(
                within(screen.getByRole('tabpanel', { name: 'Effects' })).getByRole('button', {
                    name: 'Distortion, Off',
                })
            ).toBeInTheDocument();
        });

        it.each([1, 2, 3, 4, 5] as const)(
            'keeps advanced tasks reachable without patch writes at legacy tier %i',
            (uiLevel) => {
                storeState.value = makeState({ uiLevel });
                renderPanel();

                const writesBeforeNavigation = {
                    params: setFermenterParamWithAudioMock.mock.calls.length,
                    commits: commitFermenterPatchMock.mock.calls.length,
                    filterChoices: selectFermenterFilterChoiceMock.mock.calls.length,
                    oscillatorChoices: selectFermenterOscillatorEngineMock.mock.calls.length,
                    patchLoads: loadFermenterPatchWithAudioMock.mock.calls.length,
                };
                function openTask(name: string) {
                    fireEvent.click(screen.getByRole('tab', { name }));
                    return within(screen.getByRole('tabpanel', { name }));
                }

                expect(openTask('Layers').getByRole('button', { name: 'Add layer' })).toBeInTheDocument();
                expect(openTask('Signal Flow').getByRole('group', { name: 'Signal flow' })).toBeInTheDocument();
                expect(openTask('Scene Morph').getByRole('group', { name: 'Scene morph' })).toBeInTheDocument();
                expect(openTask('Spectrum').getByRole('img', { name: 'Spectrum, no sound' })).toBeInTheDocument();

                expect({
                    params: setFermenterParamWithAudioMock.mock.calls.length,
                    commits: commitFermenterPatchMock.mock.calls.length,
                    filterChoices: selectFermenterFilterChoiceMock.mock.calls.length,
                    oscillatorChoices: selectFermenterOscillatorEngineMock.mock.calls.length,
                    patchLoads: loadFermenterPatchWithAudioMock.mock.calls.length,
                }).toEqual(writesBeforeNavigation);
            }
        );
    });

    describe('portamento display (modulation section)', () => {
        it('shows "Off" when portamento time is 0', () => {
            storeState.value = makeState({ portamentoTime: 0 });
            renderPanel();
            fireEvent.click(screen.getByRole('tab', { name: /modulation/i }));
            expect(screen.getByText('Off')).toBeInTheDocument();
        });

        it('shows the time in milliseconds when portamento is non-zero', () => {
            storeState.value = makeState({ portamentoTime: 0.125 });
            renderPanel();
            fireEvent.click(screen.getByRole('tab', { name: /modulation/i }));
            // 0.125 * 1000 = 125 ms
            expect(screen.getByText('125 ms')).toBeInTheDocument();
        });
    });

    describe('engine name fallback', () => {
        it('falls back to Wavetable when the engine index is out of range', () => {
            storeState.value = makeState({ oscEngine: 99 });
            renderPanel();
            expect(screen.getAllByText('Wavetable').length).toBeGreaterThan(0);
        });
    });

    describe('user patch sanitization', () => {
        it('should sanitize malformed stored user patches before rendering the preset browser', async () => {
            window.localStorage.setItem(
                'fermenter-user-patches',
                JSON.stringify([
                    { id: 123, name: 'Bad id', patch: { filterCutoff: 111 } },
                    { id: 'bad-name', name: null, patch: { filterCutoff: 222 } },
                    { id: 'bad-patch', name: 'Bad patch', patch: null },
                    {
                        id: 'good',
                        name: 'Good patch',
                        patch: {
                            filterCutoff: 7600,
                            macros: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8],
                            masterGain: Number.POSITIVE_INFINITY,
                            name: 'Ignored stored patch name',
                        },
                    },
                ])
            );

            renderPanel();

            await waitFor(() => {
                const props = presetBrowserMock.mock.lastCall?.[0];
                expect(props?.userPatches).toHaveLength(1);
            });
            const props = presetBrowserMock.mock.lastCall?.[0];
            expect(props?.userPatches[0]?.id).toBe('good');
            expect(props?.userPatches[0]?.name).toBe('Good patch');
            expect(props?.userPatches[0]?.patch).toMatchObject({
                filterCutoff: 7600,
                macros: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8],
                masterGain: DEFAULT_PATCH.masterGain,
                name: 'Good patch',
            });
        });
    });

    describe('save flow', () => {
        it('reflects a newly saved user patch in the preset browser', async () => {
            const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
            render(
                <QueryClientProvider client={client}>
                    <FermenterPanel deviceId="fermenter-1" />
                </QueryClientProvider>
            );

            await waitFor(() => {
                const query = client.getQueryCache().find({ queryKey: ['fermenter', 'user-patches'] });
                expect(query === undefined || query.state.status === 'success').toBe(true);
            });

            const openSave = screen.getAllByRole('button').find((button) => button.querySelector('svg.lucide-save'));
            expect(openSave).toBeDefined();
            fireEvent.click(openSave!);

            const nameInput = screen.getByPlaceholderText('Name…');
            fireEvent.change(nameInput, { target: { value: 'My patch' } });
            fireEvent.keyDown(nameInput, { key: 'Enter' });

            await waitFor(() => {
                const props = presetBrowserMock.mock.lastCall?.[0] as
                    { userPatches: Array<{ name: string }> } | undefined;
                expect(
                    props?.userPatches.map((userPatch) => userPatch.name),
                    'saved patch must reach the preset browser without a remount'
                ).toContain('My patch');
            });
        });

        it('dismisses the save input on Escape without saving', () => {
            renderPanel();
            const openSave = screen.getAllByRole('button').find((button) => button.querySelector('svg.lucide-save'));
            fireEvent.click(openSave!);

            const nameInput = screen.getByPlaceholderText('Name…');
            fireEvent.keyDown(nameInput, { key: 'Escape' });

            expect(screen.queryByPlaceholderText('Name…')).not.toBeInTheDocument();
        });
    });

    describe('preset loading', () => {
        it('loads a non-init factory preset with its overridden values', () => {
            renderPanel();
            fireEvent.click(screen.getByText('Load Sub Bass'));

            const call = commitFermenterPatchMock.mock.calls.find(
                ([input]) => input.patch?.name === 'Sourdough Starter'
            );
            expect(call).toBeTruthy();
            expect(call![0].deviceId).toBe('fermenter-1');
            expect(call![0].patch.filterCutoff).toBe(500);
            expect(DEFAULT_PATCH.filterCutoff).not.toBe(500);
        });

        it('returns without applying when the preset id does not exist', () => {
            renderPanel();
            commitFermenterPatchMock.mockClear();
            fireEvent.click(screen.getByText('Load Missing'));

            expect(commitFermenterPatchMock).not.toHaveBeenCalled();
        });

        it('prefers a user patch over a factory preset with the same id', async () => {
            window.localStorage.setItem(
                'fermenter-user-patches',
                JSON.stringify([
                    {
                        id: 'fermenter-init',
                        name: 'My Custom Init',
                        patch: { oscLevel: 0.3 },
                    },
                ])
            );

            renderPanel();
            await waitFor(() => {
                expect(screen.getByTestId('preset-browser').textContent).toContain('My Custom Init');
            });

            fireEvent.click(screen.getByText('Load Init'));

            const call = commitFermenterPatchMock.mock.calls.find(([input]) => input.patch?.name === 'My Custom Init');
            expect(call).toBeTruthy();
            expect(call![0].patch.oscLevel).toBe(0.3);
        });
    });

    describe('section param routing', () => {
        // Each knob in the active section is a functional mock that emits
        // value+1 on click. Asserting setFermenterParamWithAudio receives the
        // right (deviceId, key, value) proves the panel wired the section
        // callback to the correct param key.

        it('routes the oscillator section knobs to their param keys', () => {
            storeState.value = makeState({ oscLevel: 0.5, oscCoarse: 0, oscFine: 0, noiseLevel: 0.2 });
            renderPanel();
            // The oscillator section is the default active section.
            for (const paramId of ['oscLevel', 'oscCoarse', 'oscFine', 'noiseLevel']) {
                clickKnobByParamId(paramId);
            }
            expectRouted('oscLevel', 1.5);
            expectRouted('oscCoarse', 1);
            expectRouted('oscFine', 1);
            expectRouted('noiseLevel', 1.2);
        });

        it('routes Engine through its selection use case and Waveform through the patch commit', () => {
            renderPanel();
            // ENGINE_NAMES[2] = 'FM', WAVEFORM_NAMES[1] = 'Saw'.
            fireEvent.click(screen.getByText('FM'));
            fireEvent.click(screen.getByText('Sine'));
            const calls = setFermenterParamWithAudioMock.mock.calls;
            expect(selectFermenterOscillatorEngineMock).toHaveBeenCalledWith('fermenter-1', 2);
            expect(calls.some(([, k]) => k === 'oscEngine')).toBe(false);
            expect(calls.some(([, k]) => k === 'oscWaveform')).toBe(false);
            expect(commitFermenterPatchMock).toHaveBeenCalledWith(
                expect.objectContaining({
                    deviceId: 'fermenter-1',
                    patch: expect.objectContaining({ oscWaveform: 0 }),
                })
            );
        });

        it('routes the filter section knobs to their param keys', () => {
            storeState.value = makeState({ filterCutoff: 1000, filterResonance: 1, filterDrive: 0.4 });
            renderPanel();
            fireEvent.click(screen.getAllByRole('tab', { name: /^Filter$/ })[0]!);
            for (const paramId of ['filterCutoff', 'filterResonance', 'filterDrive']) {
                clickKnobByParamId(paramId);
            }
            expectRouted('filterCutoff', 1001);
            expectRouted('filterResonance', 2);
            expectRouted('filterDrive', 1.4);
        });

        it('routes the LFO knobs (envelopes section) to their param keys', () => {
            storeState.value = makeState({ lfoRate: 2, lfoPitchAmount: 0.5, lfoFilterAmount: 0.3 });
            renderPanel();
            fireEvent.click(screen.getByRole('tab', { name: /envelopes/i }));
            for (const paramId of ['lfoRate', 'lfoPitchAmount', 'lfoFilterAmount']) {
                clickKnobByParamId(paramId);
            }
            expectRouted('lfoRate', 3);
            expectRouted('lfoPitchAmount', 1.5);
            expectRouted('lfoFilterAmount', 1.3);
        });

        it('renders the portamento knob and its zero-state readout', () => {
            storeState.value = makeState({ portamentoTime: 0 });
            renderPanel();
            fireEvent.click(screen.getByRole('tab', { name: /modulation/i }));
            expect(within(screen.getByRole('group', { name: 'Glide' })).getByTestId('midi-learn-knob')).toHaveAttribute(
                'data-paramid',
                'portamentoTime'
            );
            expect(screen.getByText('Off')).toBeInTheDocument();
        });

        it('routes the modulation knobs and glide keys to their param keys', () => {
            renderPanel();
            fireEvent.click(screen.getByRole('tab', { name: /modulation/i }));
            const emitted = [
                ['msegToFilter', 1],
                ['seqRate', 5],
                ['seqToPitch', 1],
                ['chaosAmount', 1],
                ['chaosSpeed', 2],
                ['oscDrift', 1],
                ['portamentoTime', 1],
            ] as const;
            for (const [paramId, value] of emitted) {
                clickKnobByParamId(paramId);
                expectRouted(paramId, value);
            }
            fireEvent.click(screen.getByRole('button', { name: 'Legato' }));
            const legato = setFermenterParamWithAudioMock.mock.calls.find(([, key]) => key === 'portamentoMode');
            expect(legato?.slice(0, 3)).toEqual(['fermenter-1', 'portamentoMode', 1]);
        });

        it('routes the unison section knobs (engine 0 default) to their param keys', () => {
            // oscEngine 0 has no controls of its own, so the source row shows its Unison group.
            storeState.value = makeState({ oscEngine: 0, unisonVoices: 2, unisonDetune: 0.1, unisonSpread: 0.5 });
            renderPanel();
            for (const paramId of ['unisonVoices', 'unisonDetune', 'unisonSpread']) {
                clickKnobByParamId(paramId);
            }
            expectRouted('unisonVoices', 3);
            expectRouted('unisonDetune', 1.1);
            expectRouted('unisonSpread', 1.5);
        });

        it('routes the pulse-width knob (only shown for analog square) to pulseWidth', () => {
            // showPW = engine === 1 && waveform === 2.
            storeState.value = makeState({ oscEngine: 1, oscWaveform: 2, pulseWidth: 0.4 });
            renderPanel();
            clickKnobByParamId('pulseWidth');
            expectRouted('pulseWidth', 1.4);
        });

        it('routes the noise-color chip selection to noiseColor', () => {
            renderPanel();
            // NOISE_COLOR_NAMES = ['White', 'Pink', 'Brown'] — clicking index 1 emits Pink.
            fireEvent.click(screen.getByText('Pink'));
            expectRouted('noiseColor', 1);
        });

        it('routes the filter model + mode chip selections to filterModel/filterMode', () => {
            renderPanel();
            fireEvent.click(screen.getAllByRole('tab', { name: /^Filter$/ })[0]!);
            // FILTER_MODE_NAMES[2] = 'Band Pass', the key's accessible name.
            fireEvent.click(screen.getByRole('button', { name: 'Band Pass' }));
            // FILTER_MODEL_NAMES[1] = 'Moog (Warm)'.
            fireEvent.click(screen.getByRole('button', { name: 'Moog (Warm)' }));
            expect(selectFermenterFilterChoiceMock.mock.calls).toEqual([
                ['fermenter-1', 'filterMode', 2],
                ['fermenter-1', 'filterModel', 1],
            ]);
            expect(setFermenterParamWithAudioMock).not.toHaveBeenCalled();
        });

        it('routes the filter env-amount + keytrack knobs to their param keys', () => {
            storeState.value = makeState({ filterEnvAmount: 0.5, filterKeytrack: 0.2 });
            renderPanel();
            fireEvent.click(screen.getAllByRole('tab', { name: /^Filter$/ })[0]!);
            clickKnobByParamId('filterEnvAmount');
            clickKnobByParamId('filterKeytrack');
            expectRouted('filterEnvAmount', 1.5);
            expectRouted('filterKeytrack', 1.2);
        });

        it('routes the LFO shape chip selection to lfoShape', () => {
            storeState.value = makeState({ lfoShape: 0 });
            renderPanel();
            fireEvent.click(screen.getByRole('tab', { name: /envelopes/i }));
            // LFO_SHAPE_NAMES[1] = 'Triangle'.
            fireEvent.click(screen.getByRole('button', { name: 'Triangle' }));
            expectRouted('lfoShape', 1);
        });
    });

    describe('macro + layer routing', () => {
        it('routes the LayerStack layer + count controls in the Layers task', () => {
            storeState.value = makeState({ numLayers: 2, activeLayer: 0 });
            renderPanel();
            fireEvent.click(screen.getByRole('tab', { name: 'Layers' }));
            // Click "Add layer" to increment numLayers (2 → 3).
            const plusBtn = screen.getByRole('button', { name: 'Add layer' });
            fireEvent.click(plusBtn);
            expectRouted('numLayers', 3);
            // Click "Layer 2" to set activeLayer.
            fireEvent.click(screen.getByText('Layer 2'));
            expectRouted('activeLayer', 1);
        });

        it('renders the SignalFlowView in the Signal Flow task', () => {
            renderPanel();
            fireEvent.click(screen.getByRole('tab', { name: 'Signal Flow' }));
            expect(
                within(screen.getByRole('tabpanel', { name: 'Signal Flow' })).getByRole('group', {
                    name: 'Signal flow',
                })
            ).toBeInTheDocument();
        });

        it('moves focus to the selected tab after a Signal Flow node switch', () => {
            renderPanel();
            fireEvent.click(screen.getByRole('tab', { name: 'Signal Flow' }));

            const flowPanel = screen.getByRole('tabpanel', { name: 'Signal Flow' });
            fireEvent.click(within(flowPanel).getByRole('button', { name: /^Oscillator,/ }));

            const oscillator = screen.getByRole('tab', { name: 'Oscillator' });
            expect(oscillator).toHaveFocus();
            expect(screen.getByRole('tabpanel', { name: 'Oscillator' })).toBeInTheDocument();
        });

        function openFromFlow(stage: RegExp): void {
            fireEvent.click(screen.getByRole('tab', { name: 'Signal Flow' }));
            fireEvent.click(
                within(screen.getByRole('tabpanel', { name: 'Signal Flow' })).getByRole('button', { name: stage })
            );
        }

        const chainKey = (name: RegExp) =>
            within(screen.getByRole('group', { name: 'Effect chain' })).getByRole('button', { name });

        it('focuses the Filter tab after its stage is opened', () => {
            renderPanel();
            openFromFlow(/^Filter,/);

            expect(screen.getByRole('tab', { name: 'Filter' })).toHaveFocus();
        });

        it.each([
            ['Voice', /^Voice,/],
            ['Reverb', /^Reverb,/],
            ['Output', /^Output,/],
        ])('opens Effects with %s chosen and focused from its stage', (_name, stage) => {
            renderPanel();
            openFromFlow(stage);

            expect(screen.getByRole('tab', { name: 'Effects' })).toHaveAttribute('aria-selected', 'true');
            expect(chainKey(stage)).toHaveAttribute('aria-pressed', 'true');
            expect(chainKey(stage)).toHaveFocus();
        });

        it('opens Effects on Distortion again from its own tab after a stage opened another effect', () => {
            renderPanel();
            openFromFlow(/^Reverb,/);
            fireEvent.click(screen.getByRole('tab', { name: 'Signal Flow' }));
            fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));

            expect(chainKey(/^Distortion,/)).toHaveAttribute('aria-pressed', 'true');
        });
    });

    describe('engine-specific controls rendering', () => {
        // renderEngineControls switches on oscEngine. Each branch renders a
        // distinct sub-section; verify the engine pane mounts the right one.
        it('renders the FM section when oscEngine is 2', () => {
            storeState.value = makeState({ oscEngine: 2 });
            renderPanel();
            expect(screen.getByRole('group', { name: 'Modulation' })).toBeInTheDocument();
        });

        it('renders the Karplus section when oscEngine is 3', () => {
            storeState.value = makeState({ oscEngine: 3 });
            renderPanel();
            // KarplusSection renders the "String" group.
            expect(screen.getByRole('group', { name: 'String' })).toBeInTheDocument();
        });

        it('renders the Granular section when oscEngine is 4', () => {
            storeState.value = makeState({ oscEngine: 4 });
            renderPanel();
            // GranularSection renders the "Grains" group.
            expect(screen.getByRole('group', { name: 'Grains' })).toBeInTheDocument();
        });

        it('renders the Additive section when oscEngine is 5', () => {
            storeState.value = makeState({ oscEngine: 5 });
            renderPanel();
            // AdditiveSection renders the "Partials" group.
            expect(screen.getByRole('group', { name: 'Partials' })).toBeInTheDocument();
        });

        it('renders the Crumbs/Sampler section when oscEngine is 6', () => {
            storeState.value = makeState({ oscEngine: 6 });
            renderPanel();
            // CrumbsSection renders "Start"/"End" position labels.
            expect(screen.getAllByText('Start').length).toBeGreaterThan(0);
        });

        it('routes the FM section knob changes through onParam', () => {
            storeState.value = makeState({ oscEngine: 2, fmFeedback: 0.3 });
            renderPanel();
            clickKnobByParamId('fmFeedback');
            expectRouted('fmFeedback', 1.3);
        });
    });

    describe('panel regions', () => {
        it('shows the measured voice count and returns to unavailable when the device is removed', async () => {
            storeState.value = makeState({ activeVoices: 4 });
            const owner = acquireFermenterTelemetry('fermenter-1');
            renderPanel();
            expect(screen.getByText('Voices unavailable')).toBeInTheDocument();
            act(() => owner.publish({ peakL: 0, peakR: 0, scopeBuffer: new Float32Array(), activeVoices: 0 }));
            await act(async () => {
                await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            });
            expect(screen.getByText('0 voices')).toBeInTheDocument();
            act(() => owner.publish({ peakL: 0, peakR: 0, scopeBuffer: new Float32Array(), activeVoices: 1 }));
            await act(async () => {
                await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            });
            expect(screen.getByText('1 voice')).toBeInTheDocument();
            act(() => owner.release());
            expect(screen.getByText('Voices unavailable')).toBeInTheDocument();
        });

        it('keeps the editor scroll region, performance controls, and preset jump available', () => {
            storeState.value = makeState({ oscEngine: 0 });
            const tabRow = renderPanelWithTabRow();

            const controls = screen.getByRole('region', { name: 'Fermenter editor controls' });
            const inspector = within(controls).getByRole('region', { name: 'Fermenter inspector' });
            const performance = within(controls).getByRole('complementary', { name: 'Macro rig' });

            expect(within(inspector).getByRole('tabpanel', { name: 'Oscillator' })).toBeInTheDocument();
            // In a wide window the readouts are in the tab row; a narrow one is covered with the patch row.
            expect(within(tabRow).getByRole('tablist', { name: 'Fermenter sections' })).toBeInTheDocument();
            expect(within(tabRow).getByText('Voices unavailable')).toBeInTheDocument();
            const macroNames = MACRO_LABELS.map((name) => within(performance).getByRole('button', { name }));
            expect(macroNames.map((name) => name.getAttribute('aria-pressed'))).toEqual(
                MACRO_LABELS.map((name) => String(name === 'Brightness'))
            );

            expect(controls.tabIndex).toBe(0);
            controls.focus();
            expect(controls).toHaveFocus();

            const presets = screen.getByRole('button', { name: 'Presets' });
            const browser = document.getElementById(presets.getAttribute('aria-controls') ?? '');
            if (!browser || !controls.contains(browser)) {
                throw new Error('Presets must control a list inside the editor scroll region');
            }
            const revealBench = vi.fn();
            Object.defineProperty(browser, 'scrollIntoView', { value: revealBench });
            fireEvent.click(presets);
            expect(browser).toHaveFocus();
            expect(revealBench).toHaveBeenCalledOnce();
            expect(browser).toHaveAccessibleName('Preset bench');
            expect(within(browser).getByRole('button', { name: 'Load Init' })).toBeInTheDocument();
        });

        it('mounts the Spectrum analyzer only in its active task', () => {
            storeState.value = makeState({ uiLevel: 1 });
            renderPanel();

            expect(screen.getByRole('tab', { name: 'Spectrum' })).toBeInTheDocument();
            expect(
                within(screen.getByRole('tabpanel', { name: 'Oscillator' })).queryByRole('img', {
                    name: 'Spectrum, no sound',
                })
            ).not.toBeInTheDocument();
            fireEvent.click(screen.getByRole('tab', { name: 'Spectrum' }));
            expect(
                within(screen.getByRole('tabpanel', { name: 'Spectrum' })).getByRole('img', {
                    name: 'Spectrum, no sound',
                })
            ).toBeInTheDocument();
        });

        it('keeps the Scene Morph control mounted while switching tasks', () => {
            renderPanel();
            fireEvent.click(screen.getByRole('tab', { name: 'Scene Morph' }));
            const scenePanel = screen.getByRole('tabpanel', { name: 'Scene Morph' });
            const morphPad = within(scenePanel).getByRole('group', { name: 'Scene morph' });

            fireEvent.click(screen.getByRole('tab', { name: 'Spectrum' }));
            expect(morphPad.closest('[hidden]')).toHaveAttribute('hidden');
            fireEvent.click(screen.getByRole('tab', { name: 'Scene Morph' }));
            expect(
                within(screen.getByRole('tabpanel', { name: 'Scene Morph' })).getByRole('group', {
                    name: 'Scene morph',
                })
            ).toBe(morphPad);
        });
    });

    describe('preset list', () => {
        function presetsKey(): HTMLElement {
            return screen.getByRole('button', { name: 'Presets' });
        }

        function openList(): HTMLElement {
            fireEvent.click(presetsKey());
            return screen.getByRole('complementary', { name: 'Preset bench' });
        }

        function expectListClosed(): void {
            expect(presetsKey()).toHaveAttribute('aria-expanded', 'false');
            expect(screen.queryByRole('complementary', { name: 'Preset bench' })).not.toBeInTheDocument();
            expect(screen.getByRole('region', { name: 'Fermenter inspector' })).toBeInTheDocument();
        }

        it('opens in place of the section and closes again from the Presets key', () => {
            renderPanel();
            expectListClosed();

            const bench = openList();
            expect(presetsKey()).toHaveAttribute('aria-expanded', 'true');
            expect(presetsKey()).toHaveAttribute('aria-controls', bench.id);
            expect(bench).toHaveFocus();
            expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument();
            expect(screen.queryByRole('region', { name: 'Fermenter inspector' })).not.toBeInTheDocument();
            expect(screen.getByRole('complementary', { name: 'Macro rig' })).toBeInTheDocument();
            expect(screen.getByRole('tablist', { name: 'Fermenter sections' })).toBeInTheDocument();

            presetsKey().focus();
            fireEvent.click(presetsKey());
            expectListClosed();
            expect(presetsKey()).toHaveFocus();
        });

        it('heads the open list with a heading only a screen reader reads', () => {
            renderPanel();

            const heading = within(openList()).getByRole('heading', { level: 3, name: 'Preset bench' });

            expect(heading).toHaveClass('sr-only');
        });

        it("draws the panel's own focus ring round the tab panel and the preset list", () => {
            renderPanel();
            const ring = [
                'focus-visible:outline-1',
                'focus-visible:-outline-offset-1',
                'focus-visible:outline-ring',
                'forced-colors:focus-visible:outline-2',
                'forced-colors:focus-visible:-outline-offset-2',
            ];

            expect(screen.getByRole('tabpanel')).toHaveClass(...ring);
            expect(openList()).toHaveClass(...ring);
        });

        it('closes from its Close key and returns focus to the Presets key', () => {
            renderPanel();
            const bench = openList();

            fireEvent.click(within(bench).getByRole('button', { name: 'Close presets' }));

            expectListClosed();
            expect(presetsKey()).toHaveFocus();
        });

        it('closes on Escape, claims the key press, and returns focus to the Presets key', () => {
            renderPanel();
            const bench = openList();

            const unclaimed = fireEvent.keyDown(within(bench).getByRole('textbox'), { key: 'Escape' });

            expect(unclaimed).toBe(false);
            expectListClosed();
            expect(presetsKey()).toHaveFocus();
        });

        it('leaves an Escape that cancels a text composition to the field, and closes on the next one', () => {
            renderPanel();
            const search = within(openList()).getByRole('textbox');
            search.focus();

            const unclaimed = fireEvent.keyDown(search, { key: 'Escape', isComposing: true });

            expect(unclaimed).toBe(true);
            expect(presetsKey()).toHaveAttribute('aria-expanded', 'true');
            expect(search).toHaveFocus();

            fireEvent.keyDown(search, { key: 'Escape' });

            expectListClosed();
        });

        // Safari ends a composition before the key press that cancelled it, so that press carries only the code.
        it('stays open on the Escape that cancels a composition in the name field, as Safari reports it', () => {
            renderPanel();
            openList();
            fireEvent.click(screen.getByRole('button', { name: 'Open save preset dialog' }));
            const field = screen.getByRole('textbox', { name: 'Preset name' });
            field.focus();

            const unclaimed = fireEvent.keyDown(field, { key: 'Escape', keyCode: 229, isComposing: false });

            expect(unclaimed).toBe(true);
            expect(presetsKey()).toHaveAttribute('aria-expanded', 'true');
            expect(field).toHaveFocus();
        });

        it.each(['Filter', 'Oscillator'])('closes when the %s tab is chosen and leaves focus on the tab', (name) => {
            renderPanel();
            openList();
            const tab = screen.getByRole('tab', { name });

            tab.focus();
            fireEvent.click(tab);

            expectListClosed();
            expect(screen.getByRole('tabpanel', { name })).toBeInTheDocument();
            expect(tab).toHaveFocus();
        });

        it('stays open after loading a preset', () => {
            renderPanel();
            const bench = openList();

            fireEvent.click(within(bench).getByRole('button', { name: 'Load Sub Bass' }));

            expect(presetsKey()).toHaveAttribute('aria-expanded', 'true');
            expect(screen.getByRole('complementary', { name: 'Preset bench' })).toBeInTheDocument();
        });

        it('keeps what was typed in the list across closing and opening', () => {
            renderPanel();
            fireEvent.change(within(openList()).getByRole('textbox'), { target: { value: 'reese' } });

            fireEvent.click(presetsKey());
            expectListClosed();

            expect(within(openList()).getByRole('textbox')).toHaveValue('reese');
        });
    });

    describe('tab row readouts and output waveform', () => {
        const SECTION_NAMES = [
            'Oscillator',
            'Filter',
            'Envelopes',
            'Modulation',
            'Effects',
            'Layers',
            'Signal Flow',
            'Scene Morph',
            'Spectrum',
        ];

        it('shows the voice count and both output levels on every tab and with the preset list open', () => {
            renderPanel();
            function expectReadouts(): void {
                expect(screen.getByText('Voices unavailable')).toBeVisible();
                expect(screen.getByRole('meter', { name: 'Left output level' })).toBeVisible();
                expect(screen.getByRole('meter', { name: 'Right output level' })).toBeVisible();
            }

            for (const name of SECTION_NAMES) {
                fireEvent.click(screen.getByRole('tab', { name }));
                expectReadouts();
            }
            fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
            expectReadouts();
        });

        it('shows the output waveform on the Spectrum tab only', () => {
            renderPanel();

            for (const name of SECTION_NAMES) {
                fireEvent.click(screen.getByRole('tab', { name }));
                const headings = screen.queryAllByRole('heading', { name: 'Waveform' });
                expect(headings).toHaveLength(name === 'Spectrum' ? 1 : 0);
                expect(screen.queryAllByRole('img', { name: 'Output waveform, no sound' })).toHaveLength(
                    name === 'Spectrum' ? 1 : 0
                );
                expect(screen.queryByRole('heading', { name: 'Output' })).not.toBeInTheDocument();
            }
        });
    });

    describe('accessible toolbar actions', () => {
        it('renders accessible patch and preset action buttons', () => {
            renderPanel();
            expect(screen.getByRole('button', { name: 'Open save preset dialog' })).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Reset patch to default' })).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Randomize patch' })).toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: 'Open save preset dialog' }));
            expect(screen.getByRole('button', { name: 'Save preset' })).toBeInTheDocument();
        });
    });
});
