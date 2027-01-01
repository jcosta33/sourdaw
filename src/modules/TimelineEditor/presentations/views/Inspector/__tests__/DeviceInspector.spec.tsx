import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
    defaultExternalPluginActivationState,
    defaultExternalPluginParameterState,
    defaultPluginGuiState,
    defaultPluginScanState,
    externalPluginActivationStore,
    externalPluginParameterStore,
    pluginGuiStore,
    pluginScanStore,
} from '#/modules/PluginHost/stores';

import { DeviceInspector } from '../DeviceInspector';

import type { Device } from '../../../../models/TrackViewTypes';

// Mock external dependencies to prevent loading Faust WASM and effect layouts
vi.mock('../layouts/BuiltinSynthLayout', () => ({}));
vi.mock('../layouts/FaustInstrumentLayout', () => ({}));
vi.mock('../layouts/HammondB3Layout', () => ({}));
vi.mock('../layouts/LufsMeterLayout', () => ({}));
vi.mock('../layouts/effects', () => ({}));

const mockGetBuiltinPlugins = vi.fn<() => readonly unknown[]>(() => []);
const mockBypassDevice = vi.fn<(deviceId: string, bypassed: boolean) => void>();
const mockProjectTrackToLiveStrip =
    vi.fn<(input: { trackId: string; activateDormantExternalPlugins: boolean }) => void>();
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        getBuiltinPlugins: () => mockGetBuiltinPlugins(),
        bypassDevice: (deviceId: string, bypassed: boolean): void => {
            mockBypassDevice(deviceId, bypassed);
        },
        projectTrackToLiveStrip: (input: { trackId: string; activateDormantExternalPlugins: boolean }): void => {
            mockProjectTrackToLiveStrip(input);
        },
    };
});

const mockEditExternalPluginParameter = vi.fn<(input: unknown) => Promise<void>>(() => Promise.resolve());
const mockOpenPluginGui = vi.fn<(instanceId: string) => Promise<void>>(() => Promise.resolve());
const mockClosePluginGui = vi.fn<(instanceId: string) => Promise<void>>(() => Promise.resolve());
const mockHasRestoreFailure = vi.fn<(instanceId: string) => boolean>(() => false);
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return {
        ...actual,
        editExternalPluginParameter: (input: unknown) => mockEditExternalPluginParameter(input),
        openPluginGui: (instanceId: string) => mockOpenPluginGui(instanceId),
        closePluginGui: (instanceId: string) => mockClosePluginGui(instanceId),
        hasUnresolvedExternalPluginRestoreFailure: (instanceId: string) => mockHasRestoreFailure(instanceId),
    };
});

const mockExecuteUserAppAction = vi.fn<(action: unknown) => Promise<void>>(() => Promise.resolve());
vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        executeUserAppAction: (action: unknown) => mockExecuteUserAppAction(action),
    };
});

vi.mock('../../../helpers/externalPluginStateFile', () => ({
    readExternalPluginStateChunk: () => Promise.resolve('Y2h1bms='),
}));

const mockResolveDeviceLayout = vi.fn<() => unknown>(() => null);
vi.mock('../deviceLayoutRegistry', () => ({
    resolveDeviceLayout: () => mockResolveDeviceLayout(),
    registerDeviceLayout: vi.fn(),
    registerPrefixLayout: vi.fn(),
    SectionHeader: ({ title }: { title: string }) => <div data-testid="section-header">{title}</div>,
}));

vi.mock('../../../components/Inspector/MetaText', () => ({
    MetaText: ({ children }: { children: React.ReactNode }) => <span data-testid="meta-text">{children}</span>,
}));

vi.mock('../../../components/Inspector/InspectorDetailHeader', () => ({
    InspectorDetailHeader: ({
        title,
        onBack,
        parentName,
        kind,
        color,
        actions,
    }: {
        title: React.ReactNode;
        onBack: () => void;
        parentName?: string;
        kind?: string;
        color?: string;
        actions?: React.ReactNode;
    }) => (
        <div data-testid="inspector-header" data-color={color}>
            <div data-testid="header-parent">{parentName}</div>
            <div data-testid="header-kind">{kind}</div>
            <div data-testid="header-title">{title}</div>
            <button data-testid="back-btn" onClick={onBack}>
                Back
            </button>
            {actions ? <div data-testid="header-actions">{actions}</div> : null}
        </div>
    ),
}));

vi.mock('../../../hooks/useTracks', () => ({
    useTracks: () => ({
        tracks: [
            { id: 'track-1', name: 'Dub Chords', kind: 'midi', color: '#ff0000' },
            { id: 'master', name: 'Master', kind: 'master', color: '#0000ff' },
        ],
        selectedTrackId: 'track-1',
    }),
}));

vi.mock('#/components/daw/MechanicalSwitch', () => ({
    MechanicalSwitch: ({ checked, onChange }: { checked: boolean; onChange: (next: boolean) => void }) => (
        <button data-testid="mechanical-switch" data-checked={checked} onClick={() => onChange(!checked)}>
            Toggle
        </button>
    ),
}));

vi.mock('../GenericDeviceLayout', () => ({
    GenericDeviceLayout: ({
        parameters,
    }: {
        parameters: ReadonlyArray<{ id: string; name: string; value: number }>;
    }) => (
        <div
            data-testid="generic-layout"
            data-param-count={parameters.length}
            data-param-ids={parameters.map((parameter) => parameter.id).join(',')}
            data-param-names={parameters.map((parameter) => parameter.name).join(',')}
            data-param-values={parameters.map((parameter) => String(parameter.value)).join(',')}
        >
            Generic Layout
        </div>
    ),
}));

const makeDevice = (overrides: Partial<Device> = {}): Device => ({
    id: 'device-1',
    name: 'Test Device',
    type: 'builtin-synth',
    bypassed: false,
    parameterValues: { gain: 0.5, cutoff: 1000 },
    ...overrides,
});

const EXTERNAL_NO_EDITOR_ALONE = 'This plugin has no editor window of its own.';
const EXTERNAL_NO_EDITOR = `${EXTERNAL_NO_EDITOR_ALONE} Its parameters are listed below.`;
const EXTERNAL_NOT_LOADED = 'This plugin is not loaded, so its parameters are not listed.';

describe('DeviceInspector', () => {
    const mockOnBack = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        mockGetBuiltinPlugins.mockReturnValue([]);
        mockResolveDeviceLayout.mockReturnValue(null);
    });

    it('should render without crashing', () => {
        render(<DeviceInspector device={makeDevice()} trackId="track-1" onBack={mockOnBack} />);
        expect(screen.getByTestId('inspector-header')).toBeInTheDocument();
    });

    it('should display device name in header', () => {
        render(<DeviceInspector device={makeDevice()} trackId="track-1" onBack={mockOnBack} />);
        expect(screen.getByText('Test Device')).toBeInTheDocument();
    });

    it('heads the device with the name of the track it sits on', () => {
        render(<DeviceInspector device={makeDevice()} trackId="track-1" onBack={mockOnBack} />);
        expect(screen.getByTestId('header-parent')).toHaveTextContent('Dub Chords');
    });

    it('hands the track colour to the header of a device on an ordinary track', () => {
        render(<DeviceInspector device={makeDevice()} trackId="track-1" onBack={mockOnBack} />);
        expect(screen.getByTestId('inspector-header')).toHaveAttribute('data-color', '#ff0000');
    });

    it('hands no colour to the header of a device on the master track', () => {
        render(<DeviceInspector device={makeDevice()} trackId="master" onBack={mockOnBack} />);
        expect(screen.getByTestId('header-parent')).toHaveTextContent('Master');
        expect(screen.getByTestId('inspector-header')).not.toHaveAttribute('data-color');
    });

    it('keeps device navigation and bypass visible above scrolling parameters', () => {
        render(<DeviceInspector device={makeDevice()} trackId="track-1" onBack={mockOnBack} />);
        const header = screen.getByTestId('device-inspector-header');

        expect(header).toHaveClass('sticky', 'top-0', 'bg-(--surface-plate-top)', 'border-b', 'border-border-soft');
        expect(header).toContainElement(screen.getByTestId('back-btn'));
        expect(header).toContainElement(screen.getByTestId('mechanical-switch'));
    });

    it('should call onBack when back button is clicked', () => {
        render(<DeviceInspector device={makeDevice()} trackId="track-1" onBack={mockOnBack} />);
        fireEvent.click(screen.getByTestId('back-btn'));
        expect(mockOnBack).toHaveBeenCalledTimes(1);
    });

    it('should reflect a non-bypassed device as a checked switch', () => {
        render(<DeviceInspector device={makeDevice({ bypassed: false })} trackId="track-1" onBack={mockOnBack} />);
        expect(screen.getByTestId('mechanical-switch').getAttribute('data-checked')).toBe('true');
    });

    it('should call bypassDevice with the inverse when the switch is toggled', () => {
        render(<DeviceInspector device={makeDevice({ bypassed: false })} trackId="track-1" onBack={mockOnBack} />);
        fireEvent.click(screen.getByTestId('mechanical-switch'));
        // switch was checked (not bypassed); onChange(false) => bypassDevice(id, !false === true)
        expect(mockBypassDevice).toHaveBeenCalledWith('device-1', true);
    });

    it('should show the empty message when the device has no parameters', () => {
        render(<DeviceInspector device={makeDevice({ parameterValues: {} })} trackId="track-1" onBack={mockOnBack} />);
        expect(screen.getByText('No parameters available for this device.')).toBeInTheDocument();
        expect(screen.queryByTestId('generic-layout')).not.toBeInTheDocument();
    });

    it('should derive parameters from parameterValues across every heuristic range branch', () => {
        const device = makeDevice({
            parameterValues: {
                volume: 0.8,
                frequency: 440,
                attack: 0.2,
                speed: 4,
                amount: 50,
                drawbar1: 6,
                resonance: 2,
                misc: -5,
            },
        });
        render(<DeviceInspector device={device} trackId="track-1" onBack={mockOnBack} />);
        const layout = screen.getByTestId('generic-layout');
        expect(layout.getAttribute('data-param-count')).toBe('8');
    });

    it('should use the layout component when the registry resolves one', () => {
        mockResolveDeviceLayout.mockReturnValue(({ parameters }: { parameters: ReadonlyArray<{ id: string }> }) => (
            <div data-testid="custom-layout" data-count={parameters.length}>
                Custom
            </div>
        ));
        render(<DeviceInspector device={makeDevice()} trackId="track-1" onBack={mockOnBack} />);
        expect(screen.getByTestId('custom-layout')).toBeInTheDocument();
        expect(screen.queryByTestId('generic-layout')).not.toBeInTheDocument();
    });

    it('should prefer a matching builtin plugin descriptor over derived parameters', () => {
        mockGetBuiltinPlugins.mockReturnValue([
            {
                id: 'builtin-synth',
                name: 'Synth',
                parameters: [
                    { id: 'p1', name: 'One', automatable: true },
                    { id: 'p2', name: 'Two', automatable: true },
                ],
            },
        ]);
        render(<DeviceInspector device={makeDevice()} trackId="track-1" onBack={mockOnBack} />);
        expect(screen.getByTestId('generic-layout').getAttribute('data-param-count')).toBe('2');
    });

    it('should resolve every declared control for a faust-fm-synth device from the real registry', async () => {
        // The fm-synth descriptor declares every input control the compiled
        // node exposes (algorithm, the four ratio/level/ADSR op blocks, gain,
        // and the note-level freq and gate). An empty declared `parameters`
        // array is not nullish, so before `gain` was declared the device fell
        // past the derive fallback and the inspector resolved no controls at
        // all — the Faust instrument layout showed its loading message
        // forever. Run against the real registry (the module mock's
        // importActual), not a hand-built descriptor, so the case fails if
        // the descriptor's parameters revert to [].
        const actual = await vi.importActual<typeof import('#/modules/Arrangement/useCases')>(
            '#/modules/Arrangement/useCases'
        );
        mockGetBuiltinPlugins.mockImplementation(actual.getBuiltinPlugins);
        render(
            <DeviceInspector
                device={makeDevice({
                    id: 'device-fm',
                    name: 'FM Synth',
                    type: 'faust-fm-synth',
                    parameterValues: { gain: 0.35 },
                })}
                trackId="track-1"
                onBack={mockOnBack}
            />
        );
        expect(screen.getByTestId('generic-layout').getAttribute('data-param-ids')).toBe(
            [
                'algorithm',
                'op1_ratio',
                'op1_level',
                'op1_attack',
                'op1_decay',
                'op1_sustain',
                'op1_release',
                'op2_ratio',
                'op2_level',
                'op2_attack',
                'op2_decay',
                'op2_sustain',
                'op2_release',
                'op3_ratio',
                'op3_level',
                'op3_attack',
                'op3_decay',
                'op3_sustain',
                'op3_release',
                'op4_ratio',
                'op4_level',
                'op4_attack',
                'op4_decay',
                'op4_sustain',
                'op4_release',
                'gain',
                'freq',
                'gate',
            ].join(',')
        );
    });

    it('should resolve every declared control for a faust-rhodes device from the real registry', async () => {
        // Same contract as the fm-synth case above, for the other Faust
        // instrument #3154 brought into descriptor scope: the descriptor
        // declares every input control the compiled rhodes node exposes,
        // including the note-level freq and gate. Run against the real
        // registry (the module mock's importActual), not a hand-built
        // descriptor, so the case fails if the descriptor's parameters
        // revert to [].
        const actual = await vi.importActual<typeof import('#/modules/Arrangement/useCases')>(
            '#/modules/Arrangement/useCases'
        );
        mockGetBuiltinPlugins.mockImplementation(actual.getBuiltinPlugins);
        render(
            <DeviceInspector
                device={makeDevice({
                    id: 'device-rhodes',
                    name: 'Warm Rhodes',
                    type: 'faust-rhodes',
                    parameterValues: { gain: 0.4 },
                })}
                trackId="track-1"
                onBack={mockOnBack}
            />
        );
        expect(screen.getByTestId('generic-layout').getAttribute('data-param-ids')).toBe(
            ['brightness', 'body_decay', 'bell_decay', 'gain', 'freq', 'gate'].join(',')
        );
    });

    it('should resolve every declared control for a faust-supersaw-unison device from the real registry', async () => {
        // Same contract for the third Faust instrument descriptor: the
        // descriptor declares every input control the compiled supersaw node
        // exposes, including the note-level freq and gate (#3172). Run against
        // the real registry (the module mock's importActual), not a
        // hand-built descriptor, so the case fails if the descriptor's
        // parameters revert to a partial set or to [].
        const actual = await vi.importActual<typeof import('#/modules/Arrangement/useCases')>(
            '#/modules/Arrangement/useCases'
        );
        mockGetBuiltinPlugins.mockImplementation(actual.getBuiltinPlugins);
        render(
            <DeviceInspector
                device={makeDevice({
                    id: 'device-supersaw',
                    name: 'Supersaw Unison',
                    type: 'faust-supersaw-unison',
                    parameterValues: { detune: 20 },
                })}
                trackId="track-1"
                onBack={mockOnBack}
            />
        );
        expect(screen.getByTestId('generic-layout').getAttribute('data-param-ids')).toBe(
            [
                'lfo_rate',
                'lfo_depth',
                'detune',
                'center_mix',
                'cutoff',
                'resonance',
                'attack',
                'decay',
                'sustain',
                'release',
                'gain',
                'freq',
                'gate',
            ].join(',')
        );
    });

    it.each([
        {
            type: 'faust-minimoog-lead',
            paramIds:
                'glide,lfo_rate,lfo_depth,detune,osc3,cutoff,resonance,env_amount,attack,decay,sustain,release,gain,freq,gate',
        },
        {
            type: 'faust-acid-bass-303',
            paramIds: 'lfo_rate,lfo_depth,cutoff,resonance,envmod,decay,slide,drive,gain,freq,gate',
        },
        {
            type: 'faust-morphing-synth',
            paramIds: 'morph,attack,decay,sustain,release,gain,freq,gate',
        },
        {
            type: 'faust-additive-synth',
            paramIds: 'rolloff,gain,freq,gate',
        },
        {
            type: 'faust-physical-model-string',
            paramIds: 'damping,excitation,body,gain,freq,gate',
        },
    ])('resolves every declared control for a $type device from the real registry', async ({ type, paramIds }) => {
        const actual = await vi.importActual<typeof import('#/modules/Arrangement/useCases')>(
            '#/modules/Arrangement/useCases'
        );
        mockGetBuiltinPlugins.mockImplementation(actual.getBuiltinPlugins);
        render(
            <DeviceInspector
                device={makeDevice({ id: `device-${type}`, name: 'Instrument', type, parameterValues: { gain: 0.35 } })}
                trackId="track-1"
                onBack={mockOnBack}
            />
        );
        expect(screen.getByTestId('generic-layout').getAttribute('data-param-ids')).toBe(paramIds);
    });

    // A project saved before the Faust builds were renamed stores the builtin's
    // name beside the Faust type; the type decides, never the shared name.
    it.each([
        {
            type: 'faust-de-esser',
            name: 'De-esser',
            paramIds: 'threshold,frequency,bandwidth,ratio,reduction,listen',
        },
        { type: 'faust-stereo-widener', name: 'Stereo Widener', paramIds: 'width,mono_bass,mono_bass_steep' },
    ])('opens a stored $type named "$name" with that type\'s own parameters', async ({ type, name, paramIds }) => {
        const actual = await vi.importActual<typeof import('#/modules/Arrangement/useCases')>(
            '#/modules/Arrangement/useCases'
        );
        mockGetBuiltinPlugins.mockImplementation(actual.getBuiltinPlugins);
        render(
            <DeviceInspector
                device={makeDevice({ id: 'device-stored', name, type })}
                trackId="track-1"
                onBack={mockOnBack}
            />
        );
        expect(screen.getByTestId('generic-layout').getAttribute('data-param-ids')).toBe(paramIds);
    });

    it('should match a builtin plugin by display name', () => {
        mockGetBuiltinPlugins.mockReturnValue([
            { id: 'other', name: 'Test Device', parameters: [{ id: 'p1', name: 'One', automatable: true }] },
        ]);
        render(<DeviceInspector device={makeDevice({ type: 'unknown-type' })} trackId="track-1" onBack={mockOnBack} />);
        expect(screen.getByTestId('generic-layout').getAttribute('data-param-count')).toBe('1');
    });

    it("should not open a third-party plugin with a namesake builtin's parameters", () => {
        mockGetBuiltinPlugins.mockReturnValue([
            { id: 'builtin-reverb', name: 'Reverb', parameters: [{ id: 'mix', name: 'Mix', automatable: true }] },
        ]);
        render(
            <DeviceInspector
                device={makeDevice({
                    type: 'external-plugin',
                    name: 'Reverb',
                    parameterValues: { 'plugin-param': 0.4 },
                })}
                trackId="track-1"
                onBack={mockOnBack}
            />
        );
        expect(screen.queryByTestId('generic-layout')).not.toBeInTheDocument();
        expect(screen.getByText(EXTERNAL_NOT_LOADED)).toBeInTheDocument();
    });
});

type ScannedPlugin = (typeof defaultPluginScanState)['scannedPlugins'][number];

describe('DeviceInspector external plugin', () => {
    const mockOnBack = vi.fn();
    const REVERB_ID = 'reverb-plugin';
    const INSTANCE_ID = 'plugin-reverb-instance';
    // Shaped as addExternalDevice creates it: the scanned plugin name, an empty parameter record, and ids.
    const addedPluginDevice = (): Device =>
        makeDevice({
            id: 'device-ext',
            name: 'Reverb',
            type: 'external-plugin',
            parameterValues: {},
            externalPluginId: REVERB_ID,
            externalInstanceId: INSTANCE_ID,
        });
    const scannedReverb = (overrides: Partial<ScannedPlugin>): ScannedPlugin => ({
        id: REVERB_ID,
        name: 'Reverb',
        vendor: 'Vendor',
        format: 'clap',
        category: 'effect',
        path: '/plugins/reverb.clap',
        version: '1.0',
        descriptor_id: 'com.vendor.reverb',
        num_inputs: 2,
        num_outputs: 2,
        num_parameters: 0,
        has_custom_ui: true,
        ...overrides,
    });
    const builtinReverb = {
        id: 'builtin-reverb',
        name: 'Reverb',
        parameters: [
            { id: 'size', name: 'Size', automatable: true },
            { id: 'decay', name: 'Decay', automatable: true },
            { id: 'mix', name: 'Mix', automatable: true },
        ],
    };
    const seedPlugin = (plugin: ScannedPlugin, status: 'loading' | 'active' | 'error' | undefined): void => {
        pluginScanStore.set({ ...defaultPluginScanState, scannedPlugins: [plugin] });
        externalPluginActivationStore.set({
            byInstanceId: status === undefined ? {} : { [INSTANCE_ID]: { status } },
        });
    };

    const seedParameters = (): void => {
        const preGain = {
            id: 7,
            name: 'Pre Gain',
            value: 0.25,
            defaultValue: 0.5,
            minValue: 0,
            maxValue: 1,
            unit: '',
            isAutomatable: true,
            displayText: null,
            stepCount: 0,
            isList: false,
            isReadOnly: false,
        };
        externalPluginParameterStore.set({
            byInstanceId: {
                [INSTANCE_ID]: {
                    engineAttached: true,
                    parameters: [preGain, { ...preGain, id: 8, name: 'Freeze', stepCount: 1 }],
                },
            },
        });
    };
    const renderPlugin = () =>
        render(<DeviceInspector device={addedPluginDevice()} trackId="track-1" onBack={mockOnBack} />);

    beforeEach(() => {
        vi.clearAllMocks();
        mockGetBuiltinPlugins.mockReturnValue([builtinReverb]);
        mockResolveDeviceLayout.mockReturnValue(null);
        mockHasRestoreFailure.mockReturnValue(false);
    });

    afterEach(() => {
        pluginScanStore.set(defaultPluginScanState);
        externalPluginActivationStore.set(defaultExternalPluginActivationState);
        externalPluginParameterStore.set(defaultExternalPluginParameterState);
        pluginGuiStore.set(defaultPluginGuiState);
    });

    it('titles a scanned plugin with its format', () => {
        seedPlugin(scannedReverb({ format: 'vst3' }), 'active');
        render(<DeviceInspector device={addedPluginDevice()} trackId="track-1" onBack={mockOnBack} />);
        expect(screen.getByTestId('header-kind')).toHaveTextContent('VST3');
    });

    it('offers the editor key and lists the published parameters when the plugin has an editor and is active', () => {
        seedPlugin(scannedReverb({ has_custom_ui: true }), 'active');
        seedParameters();
        renderPlugin();
        expect(screen.getByRole('button', { name: 'Open editor for Reverb' })).toHaveTextContent('Open Editor');
        expect(screen.queryByText(EXTERNAL_NO_EDITOR)).not.toBeInTheDocument();
        expect(screen.queryByTestId('generic-layout')).not.toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Pre Gain' })).toBeInTheDocument();
    });

    it('opens the editor from its key, and closes it from the same key while it is open', () => {
        seedPlugin(scannedReverb({ has_custom_ui: true }), 'active');
        renderPlugin();

        fireEvent.click(screen.getByRole('button', { name: 'Open editor for Reverb' }));
        expect(mockOpenPluginGui).toHaveBeenCalledExactlyOnceWith(INSTANCE_ID);

        act(() => {
            pluginGuiStore.set({ byInstanceId: { [INSTANCE_ID]: { isOpen: true } } });
        });
        const closeKey = screen.getByRole('button', { name: 'Close editor for Reverb' });
        expect(closeKey).toHaveAttribute('aria-pressed', 'true');
        expect(closeKey).toHaveTextContent('Close Editor');
        fireEvent.click(closeKey);
        expect(mockClosePluginGui).toHaveBeenCalledExactlyOnceWith(INSTANCE_ID);
    });

    it('says why the editor did not open', () => {
        seedPlugin(scannedReverb({ has_custom_ui: true }), 'active');
        pluginGuiStore.set({ byInstanceId: { [INSTANCE_ID]: { isOpen: false, error: 'No window server' } } });
        renderPlugin();
        expect(screen.getByRole('alert')).toHaveTextContent('No window server');
    });

    it('says the plugin has no editor window, and offers no editor key, when the scan reports none', () => {
        seedPlugin(scannedReverb({ has_custom_ui: false }), 'active');
        seedParameters();
        renderPlugin();
        expect(screen.getByText(EXTERNAL_NO_EDITOR)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /editor for/ })).not.toBeInTheDocument();
        expect(screen.queryByTestId('generic-layout')).not.toBeInTheDocument();
    });

    it('points at no list when a plugin with no editor window has no parameters listed', () => {
        seedPlugin(scannedReverb({ has_custom_ui: false }), 'active');
        renderPlugin();
        expect(screen.getByText(EXTERNAL_NO_EDITOR_ALONE)).toBeInTheDocument();
    });

    it.each([
        { status: 'loading' as const, sentence: 'Loading Reverb…' },
        { status: 'error' as const, sentence: 'Reverb could not be started.' },
    ])('offers no editor key while the plugin is $status', ({ status, sentence }) => {
        seedPlugin(scannedReverb({ has_custom_ui: true }), status);
        renderPlugin();
        expect(screen.getByText(sentence)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /editor for/ })).not.toBeInTheDocument();
    });

    it('shows why a loaded plugin is degraded', () => {
        seedPlugin(scannedReverb({}), 'active');
        externalPluginActivationStore.set({
            byInstanceId: { [INSTANCE_ID]: { status: 'active', message: 'Running without its sidechain.' } },
        });
        renderPlugin();
        expect(screen.getByText('Running without its sidechain.')).toBeInTheDocument();
    });

    it('bypasses the plugin from the switch in its header, which stays with the title', () => {
        seedPlugin(scannedReverb({}), 'active');
        renderPlugin();
        const toggle = screen.getByRole('switch', { name: 'Reverb on' });

        expect(screen.getByTestId('device-inspector-header')).toContainElement(toggle);
        expect(toggle).toBeChecked();
        expect(screen.getByText('On')).toBeInTheDocument();
        fireEvent.click(toggle);
        expect(mockBypassDevice).toHaveBeenCalledExactlyOnceWith('device-ext', true);
        expect(screen.queryByTestId('mechanical-switch')).not.toBeInTheDocument();
    });

    it('tries a failed plugin again from Retry', () => {
        seedPlugin(scannedReverb({}), 'error');
        renderPlugin();

        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

        expect(mockProjectTrackToLiveStrip).toHaveBeenCalledExactlyOnceWith({
            trackId: 'track-1',
            activateDormantExternalPlugins: true,
        });
        expect(screen.queryByRole('button', { name: 'Replace saved state…' })).not.toBeInTheDocument();
    });

    it('replaces a rejected saved state with the chosen file', async () => {
        mockHasRestoreFailure.mockReturnValue(true);
        seedPlugin(scannedReverb({}), 'error');
        const { container } = renderPlugin();
        const input = container.querySelector<HTMLInputElement>('input[type="file"]');
        expect(input).not.toBeNull();

        fireEvent.click(screen.getByRole('button', { name: 'Replace saved state…' }));
        fireEvent.change(input!, { target: { files: [new File(['chunk-bytes'], 'plugin-state.fxp')] } });

        await waitFor(() => {
            expect(mockExecuteUserAppAction).toHaveBeenCalledWith({
                type: 'setExternalPluginState',
                payload: { intent: 'replacement', deviceId: 'device-ext', stateChunk: 'Y2h1bms=' },
            });
        });
    });

    it.each(['Delete', 'Backspace'])('keeps %s on its controls from the app, and leaves it to text fields', (key) => {
        seedPlugin(scannedReverb({ has_custom_ui: true }), 'active');
        seedParameters();
        renderPlugin();
        const appKeys = vi.fn();
        window.addEventListener('keydown', appKeys);

        const controls = [
            screen.getByRole('slider', { name: 'Pre Gain' }),
            screen.getByRole('switch', { name: 'Freeze' }),
            screen.getByRole('switch', { name: 'Reverb on' }),
            screen.getByRole('button', { name: 'Open editor for Reverb' }),
            screen.getByTestId('back-btn'),
        ];
        const passed = controls.map((control) => fireEvent.keyDown(control, { key }));
        expect(passed).toEqual([false, false, false, false, false]);
        expect(appKeys).not.toHaveBeenCalled();

        expect(fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Filter parameters' }), { key })).toBe(true);
        expect(appKeys).toHaveBeenCalledTimes(1);
        window.removeEventListener('keydown', appKeys);
    });

    it.each(['Delete', 'Backspace'])('takes focus itself and keeps %s pressed there from the app', (key) => {
        seedPlugin(scannedReverb({ has_custom_ui: true }), 'active');
        seedParameters();
        renderPlugin();
        const appKeys = vi.fn();
        window.addEventListener('keydown', appKeys);
        const view = screen.getByRole('group', { name: 'Reverb plugin' });

        view.focus();

        expect(view).toHaveFocus();
        expect(fireEvent.keyDown(view, { key })).toBe(false);
        expect(appKeys).not.toHaveBeenCalled();
        window.removeEventListener('keydown', appKeys);
    });

    it('moves focus to the view on a read-only bar or stepped slider press without stealing internal focus', () => {
        seedPlugin(scannedReverb({ has_custom_ui: true }), 'active');
        const base = {
            id: 7,
            name: 'Pre Gain',
            value: 0.25,
            defaultValue: 0.5,
            minValue: 0,
            maxValue: 1,
            unit: '',
            isAutomatable: true,
            displayText: null,
            stepCount: 0,
            isList: false,
            isReadOnly: false,
        };
        externalPluginParameterStore.set({
            byInstanceId: {
                [INSTANCE_ID]: {
                    engineAttached: true,
                    parameters: [
                        base,
                        { ...base, id: 8, name: 'Meter', isReadOnly: true },
                        { ...base, id: 9, name: 'Mode', value: 0, maxValue: 7, stepCount: 7, isList: true },
                    ],
                },
            },
        });
        render(
            <>
                <button type="button">Outside</button>
                <DeviceInspector device={addedPluginDevice()} trackId="track-1" onBack={mockOnBack} />
            </>
        );
        const appKeys = vi.fn();
        window.addEventListener('keydown', appKeys);
        const outside = screen.getByRole('button', { name: 'Outside' });
        const view = screen.getByRole('group', { name: 'Reverb plugin' });
        const meterBar = screen.getByRole('slider', { name: 'Meter' }).closest('[data-slot="slider"]');
        const modeTrack = screen.getByRole('slider', { name: 'Mode' }).closest('[data-slot="slider"]');
        expect(meterBar).not.toBeNull();
        expect(modeTrack).not.toBeNull();

        try {
            outside.focus();
            fireEvent.pointerDown(meterBar!);
            expect(view).toHaveFocus();
            expect(fireEvent.keyDown(document.activeElement!, { key: 'Delete' })).toBe(false);
            expect(appKeys).not.toHaveBeenCalled();

            outside.focus();
            fireEvent.pointerDown(modeTrack!);
            expect(view).toHaveFocus();
            expect(fireEvent.keyDown(document.activeElement!, { key: 'Delete' })).toBe(false);
            expect(appKeys).not.toHaveBeenCalled();

            const preGain = screen.getByRole('slider', { name: 'Pre Gain' });
            preGain.focus();
            fireEvent.pointerDown(meterBar!);
            expect(preGain).toHaveFocus();
        } finally {
            window.removeEventListener('keydown', appKeys);
        }
    });

    it('moves focus to the plugin view when Retry is clicked', () => {
        seedPlugin(scannedReverb({}), 'error');
        renderPlugin();
        const retry = screen.getByRole('button', { name: 'Retry' });
        retry.focus();

        fireEvent.click(retry);

        expect(screen.getByRole('group', { name: 'Reverb plugin' })).toHaveFocus();
    });

    it('moves focus to the plugin view when Replace saved state… is clicked', () => {
        mockHasRestoreFailure.mockReturnValue(true);
        seedPlugin(scannedReverb({}), 'error');
        renderPlugin();
        const replace = screen.getByRole('button', { name: 'Replace saved state…' });
        replace.focus();

        fireEvent.click(replace);

        expect(screen.getByRole('group', { name: 'Reverb plugin' })).toHaveFocus();
    });

    it('resets the parameter list state when the inspector switches to another plugin instance', async () => {
        mockEditExternalPluginParameter.mockRejectedValueOnce(new Error('refused'));
        const instanceB = 'plugin-reverb-instance-b';
        const parameterOf = (value: number) => ({
            id: 7,
            name: 'Pre Gain',
            value,
            defaultValue: 0,
            minValue: 0,
            maxValue: 1,
            unit: '',
            isAutomatable: true,
            displayText: null,
            stepCount: 0,
            isList: false,
            isReadOnly: false,
        });
        seedPlugin(scannedReverb({ has_custom_ui: true }), 'active');
        externalPluginActivationStore.set({
            byInstanceId: { [INSTANCE_ID]: { status: 'active' }, [instanceB]: { status: 'active' } },
        });
        externalPluginParameterStore.set({
            byInstanceId: {
                [INSTANCE_ID]: { engineAttached: true, parameters: [parameterOf(0.25)] },
                [instanceB]: { engineAttached: true, parameters: [parameterOf(0.75)] },
            },
        });
        const { rerender } = render(
            <DeviceInspector device={addedPluginDevice()} trackId="track-1" onBack={mockOnBack} />
        );
        fireEvent.change(screen.getByRole('searchbox', { name: 'Filter parameters' }), { target: { value: 'pre' } });
        fireEvent.keyDown(screen.getByRole('slider', { name: 'Pre Gain' }), { key: 'PageUp' });
        expect(await screen.findByText('The plugin refused this change.')).toBeInTheDocument();

        rerender(
            <DeviceInspector
                device={{ ...addedPluginDevice(), externalInstanceId: instanceB }}
                trackId="track-1"
                onBack={mockOnBack}
            />
        );

        expect(screen.queryByText('The plugin refused this change.')).not.toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Pre Gain' })).toHaveAttribute('aria-valuenow', '0.75');
        expect(screen.getByRole('searchbox', { name: 'Filter parameters' })).toHaveValue('');
    });

    it('still shows a builtin Reverb its own controls', () => {
        render(
            <DeviceInspector
                device={makeDevice({ type: 'builtin-reverb', name: 'Reverb', parameterValues: {} })}
                trackId="track-1"
                onBack={mockOnBack}
            />
        );
        expect(screen.getByTestId('generic-layout').getAttribute('data-param-ids')).toBe('size,decay,mix');
    });
});
