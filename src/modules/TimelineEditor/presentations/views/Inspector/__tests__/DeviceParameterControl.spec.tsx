import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getPluginById } from '#/modules/Arrangement/useCases';
import * as audioEngineUseCases from '#/modules/AudioEngine/useCases';

import { DeviceParameterControl } from '../DeviceParameterControl';
import { TrackAutomationSection } from '../TrackAutomationSection';

import { openFoldRows } from './foldRows';

import type { DeviceParameterView } from '../../../../models/PluginDescriptorViewTypes';
import type { Device, Track } from '../../../../models/TrackViewTypes';

// Mock external dependencies
const mockSetDeviceParameter = vi.fn();
const mockExecuteUserAppAction = vi.hoisted(() =>
    vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve())
);
const mockExecuteUserAppActionBatch = vi.hoisted(() =>
    vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve())
);
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: (...args: unknown[]) => mockExecuteUserAppAction(...args),
    executeUserAppActionBatch: (...args: unknown[]) => mockExecuteUserAppActionBatch(...args),
}));
vi.mock('#/modules/Project/useCases', () => ({
    captureProjectTransitionAuthority: () => ({ isCurrent: () => true }),
}));
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        setDeviceParameter: (...args: unknown[]) => mockSetDeviceParameter(...args),
    };
});

const mockAddAutomationLane = vi.fn();
const mockRemoveAutomationLane = vi.fn();
vi.mock('#/modules/Automation/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/useCases')>();
    return {
        ...actual,
        addAutomationLane: (...args: unknown[]) => mockAddAutomationLane(...args),
        removeAutomationLane: (...args: unknown[]) => mockRemoveAutomationLane(...args),
    };
});

const mockUseStore = vi.fn((_store: unknown, defaultState: unknown) => defaultState);
const mockMidiLearnRotaryKnob = vi.hoisted(() => vi.fn());
vi.mock('#/infra/store/useStore', () => ({
    useStore: (store: unknown, defaultState: unknown) => mockUseStore(store, defaultState),
}));

// DeviceParameterControl's modulation subscription uses the real
// useStoreSelector hook (narrow subscription). Feed it a `null` snapshot — same
// as the untouched `useStore` default below — so every existing case here keeps
// its prior "no modulation" behavior.
vi.mock('#/infra/store/useStoreSelector', () => ({
    useStoreSelector: (_store: unknown, selector: (state: unknown) => unknown) => selector(null),
}));

vi.mock('#/modules/Automation/stores', () => ({
    automationStore: { id: 'automation' },
    modulationStore: { id: 'modulation' },
    modulationRuntimeStore: { id: 'modulationRuntime' },
    modulationDragPreviewStore: { id: 'modulationDragPreview' },
}));

vi.mock('#/components/daw/DawCompactSelect', () => ({
    DawCompactSelect: ({
        value,
        onChange,
        className,
        title,
        children,
    }: {
        value: number;
        onChange: (e: React.ChangeEvent<HTMLSelectElement>) => void;
        className?: string;
        title?: string;
        children: React.ReactNode;
    }) => (
        <select data-testid="compact-select" value={value} onChange={onChange} className={className} title={title}>
            {children}
        </select>
    ),
}));

vi.mock('#/components/ui/bipolar-slider', () => ({
    BipolarSlider: ({
        value,
        onValueChange,
        showValue = true,
        formatValue = String,
        'aria-label': ariaLabel,
        'aria-valuetext': ariaValueText,
    }: {
        value: number;
        onValueChange: (v: number) => void;
        showValue?: boolean;
        formatValue?: (v: number) => string;
        'aria-label'?: string;
        'aria-valuetext'?: string;
    }) => (
        <div>
            <input
                type="range"
                data-testid="bipolar-slider"
                aria-label={ariaLabel}
                aria-valuetext={ariaValueText}
                value={value}
                onChange={(event) => onValueChange(Number(event.target.value))}
            />
            {showValue ? <span data-testid="bipolar-slider-readout">{formatValue(value)}</span> : null}
        </div>
    ),
}));

// Spread `importOriginal` so a control added to the ControlSurface barrel later
// does not resolve to `undefined` here and red every render in this file.
vi.mock('#/modules/ControlSurface/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/ControlSurface/presentations/views')>()),
    MidiLearnButton: () => <button data-testid="midi-learn-btn">Learn</button>,
    MidiLearnRotaryKnob: (props: { value: number; onChange: (value: number) => void; 'aria-label'?: string }) => {
        mockMidiLearnRotaryKnob(props);
        return (
            <button
                data-testid="rotary-knob"
                data-value={props.value}
                aria-label={props['aria-label']}
                onClick={() => props.onChange(props.value + 1)}
            >
                Knob
            </button>
        );
    },
}));

function useAutomationLanes(lanes: Array<{ id: string; trackId: string; parameterId: string; clipId?: string }>): void {
    mockUseStore.mockImplementation((store: unknown, defaultState: unknown) => {
        if (typeof store === 'object' && store !== null && 'id' in store && store.id === 'automation') {
            return { lanes };
        }
        return defaultState;
    });
}

describe('DeviceParameterControl', () => {
    const mockDevice: Device = {
        id: 'device-1',
        name: 'Test Device',
        type: 'effect',
        bypassed: false,
        parameterValues: { gain: 0.5 },
    };

    const mockParam: DeviceParameterView = {
        id: 'gain',
        deviceId: 'device-1',
        name: 'Gain',
        type: 'float',
        value: 0.5,
        defaultValue: 0.5,
        minValue: 0,
        maxValue: 1,
        unit: '',
        automatable: true,
        hasAutomation: false,
    };

    beforeEach(() => {
        vi.clearAllMocks();
        configureAutomergeStoragePort(null);
        mockSetDeviceParameter.mockReturnValue(true);
        const track = createTrack({ id: 'track-1', name: 'Test', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({ tracks: [{ ...track, devices: [mockDevice] }], selectedTrackId: 'track-1', ghostClips: [] });
        mockUseStore.mockImplementation((_store: unknown, defaultState: unknown) => defaultState);
    });

    it('should render without crashing', () => {
        render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);
        expect(screen.getByText('Gain')).toBeInTheDocument();
    });

    it('should display parameter name', () => {
        render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);
        expect(screen.getByText('Gain')).toBeInTheDocument();
    });

    it('should display parameter value', () => {
        // Three decimals, was two. Precision now follows the step rather than
        // the declared span, and a 0..1 parameter steps by 0.005 — the third
        // decimal is the one the knob actually moves in, so hiding it rounded
        // away real changes. Deliberate; capped at three.
        render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);
        expect(screen.getByText('0.500')).toBeInTheDocument();
    });

    it('should render rotary knob for float parameters', () => {
        render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);
        expect(screen.getByTestId('rotary-knob')).toBeInTheDocument();
        expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    });

    it('gives the rotary knob the parameter name as its accessible name', () => {
        render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);
        expect(screen.getByTestId('rotary-knob')).toHaveAttribute('aria-label', 'Gain');
    });

    it.each([
        ['faust-gain-utility', 'invert_phase', 'Invert Phase'],
        ['faust-de-esser', 'listen', 'Listen'],
    ] as const)('shows %s/%s according to the Faust selector', (deviceType, paramId, name) => {
        const param = declaredParam(deviceType, paramId);
        const device: Device = {
            id: 'faust-device',
            name: deviceType,
            type: deviceType,
            bypassed: false,
            parameterValues: { [paramId]: 0.99 },
        };
        const view = render(<DeviceParameterControl param={param} device={device} trackId="track-1" />);
        const control = screen.getByRole('switch', { name });
        expect(control).toHaveAttribute('aria-checked', 'false');
        fireEvent.click(control);
        expect(mockExecuteUserAppAction).toHaveBeenLastCalledWith(
            expect.objectContaining({
                type: 'setDeviceParameter',
                payload: expect.objectContaining({ paramId, value: 1, expectedValue: 0.99 }),
            }),
            { shouldExecute: expect.any(Function) }
        );
        view.rerender(
            <DeviceParameterControl
                param={param}
                device={{ ...device, parameterValues: { [paramId]: 1 } }}
                trackId="track-1"
            />
        );
        expect(screen.getByRole('switch', { name })).toHaveAttribute('aria-checked', 'true');
        fireEvent.click(screen.getByRole('switch', { name }));
        expect(mockExecuteUserAppAction).toHaveBeenLastCalledWith(
            expect.objectContaining({
                type: 'setDeviceParameter',
                payload: expect.objectContaining({ paramId, value: 0, expectedValue: 1 }),
            }),
            { shouldExecute: expect.any(Function) }
        );
    });

    it('renders a declared bool as a named switch with its checked state', () => {
        const param = declaredParam('builtin-stereo-widener', 'width-mono-bass-steep');
        expect(param.type).toBe('bool');
        const device: Device = {
            id: 'device-widener',
            name: 'Stereo Widener',
            type: 'builtin-stereo-widener',
            bypassed: false,
            parameterValues: { 'width-mono-bass-steep': 1 },
        };

        render(<DeviceParameterControl param={param} device={device} trackId="track-1" />);

        const control = screen.getByRole('switch', { name: 'Steep Mono Bass' });
        expect(control).toBeChecked();
        expect(control).toHaveAttribute('aria-checked', 'true');
        expect(control).not.toHaveAttribute('aria-pressed');
        expect(screen.queryByTestId('rotary-knob')).not.toBeInTheDocument();
        expect(screen.getByTestId('midi-learn-btn')).toBeInTheDocument();
    });

    it('toggles a bool to exact 0 and 1 values through the guarded user action', () => {
        const param = declaredParam('builtin-stereo-widener', 'width-mono-bass-steep');
        const device: Device = {
            id: 'device-widener',
            name: 'Stereo Widener',
            type: 'builtin-stereo-widener',
            bypassed: false,
            parameterValues: { 'width-mono-bass-steep': 1 },
        };
        const view = render(<DeviceParameterControl param={param} device={device} trackId="track-1" />);

        fireEvent.click(screen.getByRole('switch', { name: 'Steep Mono Bass' }));

        expect(mockSetDeviceParameter).not.toHaveBeenCalled();
        expect(mockExecuteUserAppAction).toHaveBeenNthCalledWith(
            1,
            {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: 'device-widener',
                    paramId: 'width-mono-bass-steep',
                    value: 0,
                    expectedTrackId: 'track-1',
                    expectedDeviceType: 'builtin-stereo-widener',
                    expectedDeviceIds: ['device-widener'],
                    expectedValuePresent: true,
                    expectedValue: 1,
                    expectedTrackFrozen: undefined,
                },
            },
            { shouldExecute: expect.any(Function) }
        );

        view.rerender(
            <DeviceParameterControl
                param={{ ...param, value: 0 }}
                device={{ ...device, parameterValues: { 'width-mono-bass-steep': 0 } }}
                trackId="track-1"
            />
        );
        const offControl = screen.getByRole('switch', { name: 'Steep Mono Bass' });
        expect(offControl).not.toBeChecked();
        fireEvent.click(offControl);

        expect(mockExecuteUserAppAction).toHaveBeenNthCalledWith(
            2,
            {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: 'device-widener',
                    paramId: 'width-mono-bass-steep',
                    value: 1,
                    expectedTrackId: 'track-1',
                    expectedDeviceType: 'builtin-stereo-widener',
                    expectedDeviceIds: ['device-widener'],
                    expectedValuePresent: true,
                    expectedValue: 0,
                    expectedTrackFrozen: undefined,
                },
            },
            { shouldExecute: expect.any(Function) }
        );
        expect(mockExecuteUserAppAction).toHaveBeenCalledTimes(2);
    });

    it('reads a MIDI CC 64 bool as on and commits exact 0 and 1 values', () => {
        const storedValue = 64 / 127;
        const param = {
            ...declaredParam('builtin-stereo-widener', 'width-mono-bass-steep'),
            value: storedValue,
        };
        const device: Device = {
            id: 'device-widener',
            name: 'Stereo Widener',
            type: 'builtin-stereo-widener',
            bypassed: false,
            parameterValues: { 'width-mono-bass-steep': storedValue },
        };
        const view = render(<DeviceParameterControl param={param} device={device} trackId="track-1" />);

        const control = screen.getByRole('switch', { name: 'Steep Mono Bass' });
        expect(control).toBeChecked();
        expect(control).toHaveTextContent('ON');
        fireEvent.click(control);

        expect(mockExecuteUserAppAction).toHaveBeenNthCalledWith(
            1,
            {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: 'device-widener',
                    paramId: 'width-mono-bass-steep',
                    value: 0,
                    expectedTrackId: 'track-1',
                    expectedDeviceType: 'builtin-stereo-widener',
                    expectedDeviceIds: ['device-widener'],
                    expectedValuePresent: true,
                    expectedValue: storedValue,
                    expectedTrackFrozen: undefined,
                },
            },
            { shouldExecute: expect.any(Function) }
        );

        view.rerender(
            <DeviceParameterControl
                param={{ ...param, value: 0 }}
                device={{ ...device, parameterValues: { 'width-mono-bass-steep': 0 } }}
                trackId="track-1"
            />
        );
        const offControl = screen.getByRole('switch', { name: 'Steep Mono Bass' });
        expect(offControl).not.toBeChecked();
        fireEvent.click(offControl);

        expect(mockExecuteUserAppAction).toHaveBeenNthCalledWith(
            2,
            {
                type: 'setDeviceParameter',
                payload: expect.objectContaining({
                    value: 1,
                    expectedValue: 0,
                }),
            },
            { shouldExecute: expect.any(Function) }
        );
        expect(mockExecuteUserAppAction).toHaveBeenCalledTimes(2);
    });

    it('reads a MIDI CC 63 bool as off and commits exact 1 with its raw expected value', () => {
        const storedValue = 63 / 127;
        const param = {
            ...declaredParam('builtin-stereo-widener', 'width-mono-bass-steep'),
            value: storedValue,
        };
        const device: Device = {
            id: 'device-widener',
            name: 'Stereo Widener',
            type: 'builtin-stereo-widener',
            bypassed: false,
            parameterValues: { 'width-mono-bass-steep': storedValue },
        };
        render(<DeviceParameterControl param={param} device={device} trackId="track-1" />);

        const control = screen.getByRole('switch', { name: 'Steep Mono Bass' });
        expect(control).not.toBeChecked();
        expect(control).toHaveAttribute('aria-checked', 'false');
        expect(control).toHaveTextContent('OFF');
        fireEvent.click(control);

        expect(mockSetDeviceParameter).not.toHaveBeenCalled();
        expect(mockExecuteUserAppAction).toHaveBeenCalledOnce();
        expect(mockExecuteUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: 'device-widener',
                    paramId: 'width-mono-bass-steep',
                    value: 1,
                    expectedTrackId: 'track-1',
                    expectedDeviceType: 'builtin-stereo-widener',
                    expectedDeviceIds: ['device-widener'],
                    expectedValuePresent: true,
                    expectedValue: storedValue,
                    expectedTrackFrozen: undefined,
                },
            },
            { shouldExecute: expect.any(Function) }
        );
    });

    it('scopes the rotary MIDI target to the parameter owner', () => {
        render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);

        expect(mockMidiLearnRotaryKnob).toHaveBeenCalledWith(
            expect.objectContaining({
                paramId: 'gain',
                targetType: 'deviceParam',
                trackId: 'track-1',
                deviceId: 'device-1',
                gestureAuthority: {
                    acquire: expect.any(Function),
                    isCurrent: expect.any(Function),
                },
            })
        );
    });

    it('spans the full engine range so a sub-0.1 shipped rate is not clamped away by the knob', () => {
        // Nebula Drift's `Sweep Phase` sits at 0.05 Hz and `factory-bass-sub`
        // ships `filterResonance: 0`. `RotaryKnob` clamps to its `min`, so any
        // control floor above a stored value rewrites that value on the first
        // drag — one-way, since neither Home nor alt-click can return to it.
        // The control's range must therefore be the range a write is held to.
        render(
            <DeviceParameterControl
                param={{ ...mockParam, id: 'phaser-rate', name: 'Rate', minValue: 0, maxValue: 10, value: 0.05 }}
                device={mockDevice}
                trackId="track-1"
            />
        );

        expect(mockMidiLearnRotaryKnob).toHaveBeenCalledWith(expect.objectContaining({ min: 0, max: 10 }));
        // Precision comes from the 0.05 step, so the shipped value reads as
        // itself rather than rounding to a floor it never had.
        expect(screen.getByText('0.05')).toBeInTheDocument();
    });

    it('never hands the knob a floor above a shipped value, for any of the widened params', () => {
        // `RotaryKnob.clamp` is `Math.max(min, Math.min(max, v))`, so this one
        // relation is the whole guard: if `min` ever exceeds a stored value,
        // the first drag rewrites it and nothing can bring it back. Checked
        // against the real shipped sub-floor values rather than a fixture.
        const shipped: Array<[string, number, number, number]> = [
            ['phaser-rate', 0, 10, 0.05],
            ['autopan-rate', 0, 10, 0.06],
            ['filterResonance', 0, 20, 0],
        ];

        for (const [id, minValue, maxValue, value] of shipped) {
            mockMidiLearnRotaryKnob.mockClear();
            render(
                <DeviceParameterControl
                    param={{ ...mockParam, id, name: id, minValue, maxValue, value }}
                    device={mockDevice}
                    trackId="track-1"
                />
            );

            const props = mockMidiLearnRotaryKnob.mock.calls[0]![0] as { min: number };
            expect(props.min).toBeLessThanOrEqual(value);
        }
    });

    it('commits a settled knob through the guarded user action', async () => {
        render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);
        await act(async () => {
            fireEvent.click(screen.getByTestId('rotary-knob'));
        });
        expect(mockSetDeviceParameter).toHaveBeenCalledWith('device-1', 'gain', 1.5, {
            transient: true,
            runtimeOwner: expect.any(Symbol),
            automationRecordingOwner: expect.any(Symbol),
        });
        expect(mockExecuteUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setDeviceParameter',
                payload: expect.objectContaining({
                    deviceId: 'device-1',
                    paramId: 'gain',
                    value: 1.5,
                    expectedValue: 0.5,
                    automationRecordingPolicy: 'suppressed',
                }),
            },
            expect.objectContaining({ shouldExecute: expect.any(Function), onCommitted: expect.any(Function) })
        );
    });

    it('keeps a transient callback off Command and commits its captured starting value once', async () => {
        render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);
        const props = mockMidiLearnRotaryKnob.mock.calls.at(-1)![0] as {
            onChange: (value: number, transient?: boolean) => void;
        };
        act(() => {
            props.onChange(0.7, true);
            props.onChange(0.9, true);
        });
        const runtimeOwner = mockSetDeviceParameter.mock.calls[0]![3].runtimeOwner;
        const automationRecordingOwner = mockSetDeviceParameter.mock.calls[0]![3].automationRecordingOwner;
        expect(runtimeOwner).toEqual(expect.any(Symbol));
        expect(automationRecordingOwner).toEqual(expect.any(Symbol));
        expect(automationRecordingOwner).not.toBe(runtimeOwner);
        expect(mockSetDeviceParameter.mock.calls).toEqual([
            ['device-1', 'gain', 0.7, { transient: true, runtimeOwner, automationRecordingOwner }],
            ['device-1', 'gain', 0.9, { transient: true, runtimeOwner, automationRecordingOwner }],
        ]);
        expect(mockExecuteUserAppAction).not.toHaveBeenCalled();
        await act(async () => {
            props.onChange(0.9, false);
        });
        expect(mockSetDeviceParameter).toHaveBeenLastCalledWith('device-1', 'gain', 0.9, {
            transient: true,
            runtimeOwner,
            automationRecordingOwner,
        });
        expect(mockExecuteUserAppAction).toHaveBeenCalledOnce();
        expect(mockExecuteUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setDeviceParameter',
                payload: expect.objectContaining({
                    value: 0.9,
                    expectedValue: 0.5,
                    expectedValuePresent: true,
                    automationRecordingPolicy: 'suppressed',
                }),
            },
            expect.objectContaining({ shouldExecute: expect.any(Function) })
        );
    });

    it('does not restore an applied preview over a later pending producer on unmount', () => {
        const release = vi.fn();
        const capture = vi.spyOn(audioEngineUseCases, 'captureDeviceParameterRuntimeWriteAuthority');
        capture.mockReturnValueOnce({
            owner: Symbol('applied preview'),
            isCurrent: () => true,
            canCommit: () => false,
            release,
        });
        try {
            const view = render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);
            const props = mockMidiLearnRotaryKnob.mock.calls.at(-1)![0] as {
                onChange: (value: number, transient?: boolean) => void;
            };
            act(() => props.onChange(0.7, true));
            expect(mockSetDeviceParameter).toHaveBeenCalledOnce();
            mockSetDeviceParameter.mockClear();

            view.unmount();

            expect(mockSetDeviceParameter).not.toHaveBeenCalled();
            expect(release).toHaveBeenCalledOnce();
            expect(mockExecuteUserAppAction).not.toHaveBeenCalled();
        } finally {
            capture.mockRestore();
        }
    });

    it('should render select for choice parameters', () => {
        const choiceParam: DeviceParameterView = {
            ...mockParam,
            type: 'choice',
            choices: ['Option A', 'Option B', 'Option C'],
        };
        render(<DeviceParameterControl param={choiceParam} device={mockDevice} trackId="track-1" />);
        expect(screen.getByTestId('compact-select')).toBeInTheDocument();
    });

    it('lets a choice select take the card width and exposes the full selected option on hover', () => {
        const choiceParam: DeviceParameterView = {
            ...mockParam,
            name: 'Kit',
            type: 'choice',
            value: 1,
            choices: ['808 Kit', 'Electronic Kit', 'Acoustic Kit'],
        };
        const device: Device = { ...mockDevice, parameterValues: { gain: 1 } };
        render(<DeviceParameterControl param={choiceParam} device={device} trackId="track-1" />);

        const select = screen.getByTestId('compact-select');
        expect(select).toHaveAttribute('title', 'Electronic Kit');
        expect(select.className).toMatch(/\bw-full\b/);
        expect(select.className).toMatch(/\bmin-w-0\b/);
        expect(select.className).toMatch(/\btruncate\b/);
        expect(select.className).not.toMatch(/\bw-\[\d+px\]/);
    });

    it('gives a legal-set select the same width rule and titles it with the member in force', () => {
        render(<DeviceParameterControl param={crustOversamplingParam()} device={crustDevice} trackId="track-1" />);

        const select = screen.getByTestId('compact-select');
        expect(select).toHaveAttribute('title', expect.stringMatching(/^4/));
        expect(select.className).not.toMatch(/\bw-\[\d+px\]/);
        expect(select.className).toMatch(/\bw-full\b/);
    });

    it('dispatches one guarded action when choice selection changes', () => {
        const choiceParam: DeviceParameterView = {
            ...mockParam,
            type: 'choice',
            choices: ['Option A', 'Option B', 'Option C'],
        };
        render(<DeviceParameterControl param={choiceParam} device={mockDevice} trackId="track-1" />);
        fireEvent.change(screen.getByTestId('compact-select'), { target: { value: '1' } });
        expect(mockSetDeviceParameter).not.toHaveBeenCalled();
        expect(mockExecuteUserAppAction).toHaveBeenCalledOnce();
        expect(mockExecuteUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setDeviceParameter',
                payload: expect.objectContaining({
                    deviceId: 'device-1',
                    paramId: 'gain',
                    value: 1,
                    expectedTrackId: 'track-1',
                    expectedDeviceType: 'effect',
                    expectedDeviceIds: ['device-1'],
                    expectedValue: 0.5,
                    expectedValuePresent: true,
                }),
            },
            { shouldExecute: expect.any(Function) }
        );
    });

    // ── A parameter whose engine distinguishes fewer settings than its range ──
    //
    // `crust/oversampling` declares 1..32 and a legal set of {1,2,4,8,16,32}.
    // Read out of the shipped registry rather than fixtured: a fixture would
    // let the control agree with a declaration the product does not have.
    function declaredParam(deviceType: string, paramId: string): DeviceParameterView {
        const parameter = getPluginById(deviceType)?.parameters.find((candidate) => candidate.id === paramId);
        if (!parameter) {
            throw new Error(`${deviceType}/${paramId} is not in the plugin registry`);
        }
        return parameter;
    }

    function crustOversamplingParam(): DeviceParameterView {
        return declaredParam('crust', 'oversampling');
    }

    const crustDevice: Device = {
        id: 'device-crust',
        name: 'Crust',
        type: 'crust',
        bypassed: false,
        parameterValues: { oversampling: 4 },
    };

    it('offers a declared legal set as itself, with no position between its members', () => {
        const param = crustOversamplingParam();
        render(<DeviceParameterControl param={param} device={crustDevice} trackId="track-1" />);

        const select = screen.getByTestId<HTMLSelectElement>('compact-select');
        expect([...select.options].map((option) => option.value)).toEqual(
            (param.legalSet?.values ?? []).map((legal) => String(legal))
        );
        // The narrowing is the whole point: the knob this replaces stepped by 1
        // over the declared span, so it offered 32 positions for 6 settings.
        expect(select.options.length).toBeLessThan(param.maxValue - param.minValue + 1);
    });

    it('writes the factor a legal-set option names, not its index', () => {
        // 2x is the case that motivated this: the engine has always built a 2x
        // stage, and no surface in the product could ask for it. Under the
        // index semantics `choice` uses, '2' would have written 2 meaning "the
        // third option" — 4x.
        render(<DeviceParameterControl param={crustOversamplingParam()} device={crustDevice} trackId="track-1" />);

        fireEvent.change(screen.getByTestId('compact-select'), { target: { value: '2' } });
        expect(mockSetDeviceParameter).not.toHaveBeenCalled();
        expect(mockExecuteUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setDeviceParameter',
                payload: expect.objectContaining({
                    deviceId: 'device-crust',
                    paramId: 'oversampling',
                    value: 2,
                    expectedValue: 4,
                    expectedValuePresent: true,
                }),
            },
            { shouldExecute: expect.any(Function) }
        );
    });

    it('shows the member in force when the stored value sits between two of them', () => {
        // 20 is reachable and stored — the old 1..32 knob stepped by 1, and a
        // learned MIDI CC scales 0..127 across the declared span. The engine
        // floors it to 16, so the control has to say 16 rather than blanking or
        // showing its first option.
        render(
            <DeviceParameterControl
                param={crustOversamplingParam()}
                device={{ ...crustDevice, parameterValues: { oversampling: 20 } }}
                trackId="track-1"
            />
        );

        expect(screen.getByTestId('compact-select')).toHaveValue('16');
    });

    it('offers gluten the three factors its oversampler builds, and not the fourth position', () => {
        // 3 sat inside the declared 1..4 and had no stage behind it. The panel
        // had already stopped offering it; the Inspector had not, and this is
        // the surface a knob still put it on.
        render(
            <DeviceParameterControl
                param={declaredParam('gluten', 'oversampling')}
                device={{
                    id: 'device-gluten',
                    name: 'Gluten',
                    type: 'gluten',
                    bypassed: false,
                    parameterValues: { oversampling: 3 },
                }}
                trackId="track-1"
            />
        );

        const select = screen.getByTestId<HTMLSelectElement>('compact-select');
        expect([...select.options].map((option) => option.value)).toEqual(['1', '2', '4']);
        // A stored 3 reads as the 2x the engine now runs for it, not as itself
        // and not as the 4x the old `_ => 4` arm gave it.
        expect(select).toHaveValue('2');
    });

    it('offers dutch-oven only the wire values that select an engine, and reads a reserved one as Plate', () => {
        // 4 and 5 are reserved for the convolution-backed engines and dispatch
        // to Plate. The 0..6 knob offered them as if they were algorithms.
        render(
            <DeviceParameterControl
                param={declaredParam('dutch-oven', 'algorithm')}
                device={{
                    id: 'device-reverb',
                    name: 'Dutch Oven',
                    type: 'dutch-oven',
                    bypassed: false,
                    parameterValues: { algorithm: 4 },
                }}
                trackId="track-1"
            />
        );

        const select = screen.getByTestId<HTMLSelectElement>('compact-select');
        expect([...select.options].map((option) => option.value)).toEqual(['0', '1', '2', '3', '6']);
        // Not '3' — the fallback is Plate, not the nearest neighbour below.
        expect(select).toHaveValue('0');
    });

    it('still gives a stepped parameter with no declared legal set the knob', () => {
        // Presence pin: without this the select branch could have swallowed
        // every `int` parameter and these cases would still pass.
        const stepped = getPluginById('crust')?.parameters.find((candidate) => candidate.id === 'scHpfFreq');
        expect(stepped?.type).toBe('int');
        expect(stepped?.legalSet).toBeUndefined();

        render(
            <DeviceParameterControl param={stepped as DeviceParameterView} device={crustDevice} trackId="track-1" />
        );
        expect(screen.getByTestId('rotary-knob')).toBeInTheDocument();
        expect(screen.queryByTestId('compact-select')).not.toBeInTheDocument();
    });

    it('should render bipolar slider for dB unit parameters', () => {
        const dbParam: DeviceParameterView = {
            ...mockParam,
            unit: 'dB',
        };
        render(<DeviceParameterControl param={dbParam} device={mockDevice} trackId="track-1" />);
        expect(screen.getByRole('slider', { name: 'Gain' })).toBeInTheDocument();
    });

    describe('slider parameter card layout', () => {
        const dbParam: DeviceParameterView = {
            ...mockParam,
            name: 'High Gain',
            unit: 'dB',
            value: -13,
            minValue: -24,
            maxValue: 24,
        };

        it('lets the label shrink and truncate instead of pushing the value group', () => {
            render(<DeviceParameterControl param={dbParam} device={mockDevice} trackId="track-1" />);
            const label = screen.getByText('High Gain');
            expect(label).toHaveClass('min-w-0', 'flex-1', 'truncate');
            expect(label).toHaveAttribute('title', 'High Gain');
        });

        it('keeps the value, MIDI learn and automation controls together in a non-shrinking group', () => {
            render(<DeviceParameterControl param={dbParam} device={mockDevice} trackId="track-1" />);
            const group = screen.getByTestId('midi-learn-btn').parentElement;
            expect(group).toHaveClass('shrink-0');
            expect(group).toContainElement(screen.getByLabelText(/Automate High Gain/i));
            expect(group).toHaveTextContent(/dB/);
            expect(group?.parentElement).toHaveClass('flex-wrap');
        });

        it('leaves the row on the right edge when the drawn automation key ends it', () => {
            render(<DeviceParameterControl param={dbParam} device={mockDevice} trackId="track-1" />);
            const group = screen.getByTestId('midi-learn-btn').parentElement;
            expect(group).not.toHaveClass('-mr-[7.5px]');
        });

        it('puts the learn key letter on the right edge when no automation key follows it', () => {
            render(
                <DeviceParameterControl
                    param={{ ...dbParam, automatable: false }}
                    device={mockDevice}
                    trackId="track-1"
                />
            );
            const group = screen.getByTestId('midi-learn-btn').parentElement;
            expect(group).toHaveClass('-mr-[7.5px]');
        });

        it('puts the learn key letter on the left edge under a knob label', () => {
            render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);
            const group = screen.getByTestId('midi-learn-btn').parentElement;
            expect(group).toHaveClass('-ml-[7.5px]');
        });

        it('shows the value once, in the header, with the parameter unit', () => {
            const device: Device = { ...mockDevice, parameterValues: { gain: -13 } };
            render(<DeviceParameterControl param={dbParam} device={device} trackId="track-1" />);
            expect(screen.queryByTestId('bipolar-slider-readout')).not.toBeInTheDocument();
            expect(screen.getAllByText(/-13(\.\d+)?\s*dB/)).toHaveLength(1);
        });

        it('exposes the formatted domain value on the slider', () => {
            const device: Device = { ...mockDevice, parameterValues: { gain: -13 } };
            render(<DeviceParameterControl param={dbParam} device={device} trackId="track-1" />);
            expect(screen.getByRole('slider', { name: 'High Gain' })).toHaveAttribute('aria-valuetext', '-13.0 dB');
        });

        it('keeps the knob label column shrinkable for non-dB units', () => {
            render(
                <DeviceParameterControl
                    param={{ ...mockParam, name: 'Frequency', unit: 'Hz' }}
                    device={mockDevice}
                    trackId="track-1"
                />
            );
            expect(screen.getByText('Frequency')).toHaveClass('min-w-0', 'truncate');
            expect(screen.getByText(/Hz/)).toHaveClass('tabular-nums');
            expect(screen.getByTestId('rotary-knob')).toBeInTheDocument();
        });
    });

    it('should render MIDI learn button', () => {
        render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);
        expect(screen.getByTestId('midi-learn-btn')).toBeInTheDocument();
    });

    it('should render automation button for automatable parameters', () => {
        render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);
        expect(screen.getByLabelText(/Automate Gain/i)).toBeInTheDocument();
    });

    it('gives the automation action a 24px target and uses semantic type roles', () => {
        render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);

        expect(screen.getByLabelText(/Automate Gain/i)).toHaveClass('size-6');
        expect(screen.getByText('Gain')).toHaveClass('text-label');
        expect(screen.getByText('0.500')).toHaveClass('text-value');
    });

    it('should dispatch addAutomationLane action when automation button is clicked without active lane', () => {
        render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);
        fireEvent.click(screen.getByLabelText(/Automate Gain/i));
        expect(mockAddAutomationLane).not.toHaveBeenCalled();
        expect(mockExecuteUserAppAction).toHaveBeenCalledExactlyOnceWith(
            {
                type: 'addAutomationLane',
                payload: {
                    trackId: 'track-1',
                    parameterId: 'device-1:gain',
                    parameterName: 'Gain',
                    laneId: expect.stringMatching(/^auto-/),
                },
            },
            expect.objectContaining({ shouldExecute: expect.any(Function), shouldCommit: expect.any(Function) })
        );
    });

    it('should batch a missing built-in base value when automating from the parameter header', () => {
        const previousTrackState = trackStore.value;
        const dutchOvenDevice: Device = {
            id: 'dutch-oven-1',
            name: 'Proof Chamber',
            type: 'dutch-oven',
            bypassed: false,
            parameterValues: { mix: 1 },
        };
        const decayEqParam: DeviceParameterView = {
            id: 'decay_eq_2',
            deviceId: 'dutch-oven',
            name: 'Decay EQ Mid',
            type: 'float',
            value: 1,
            defaultValue: 1,
            minValue: 0.25,
            maxValue: 4,
            unit: 'x',
            scaling: 'linear',
            automatable: true,
            hasAutomation: false,
        };
        trackStore.set({
            tracks: [{ ...createTrack({ id: 'track-1', name: 'Space Bus', kind: 'bus' }), devices: [dutchOvenDevice] }],
            selectedTrackId: 'track-1',
        });
        try {
            render(<DeviceParameterControl param={decayEqParam} device={dutchOvenDevice} trackId="track-1" />);
            fireEvent.click(screen.getByLabelText(/Automate Decay EQ Mid/i));
            expect(mockAddAutomationLane).not.toHaveBeenCalled();
            expect(mockExecuteUserAppActionBatch).toHaveBeenCalledExactlyOnceWith(
                [
                    expect.objectContaining({
                        type: 'setDeviceParameter',
                        payload: expect.objectContaining({
                            deviceId: 'dutch-oven-1',
                            paramId: 'decay_eq_2',
                            value: 1,
                            expectedValuePresent: false,
                            automationRecordingPolicy: 'suppressed',
                        }),
                    }),
                    {
                        type: 'addAutomationLane',
                        payload: {
                            trackId: 'track-1',
                            parameterId: 'dutch-oven-1:decay_eq_2',
                            parameterName: 'Decay EQ Mid',
                            laneId: expect.stringMatching(/^auto-/),
                        },
                    },
                ],
                expect.objectContaining({ groupLabel: expect.any(String) })
            );
        } finally {
            trackStore.set(previousTrackState);
        }
    });

    it('should call removeAutomationLane when automation button is clicked with active lane', () => {
        useAutomationLanes([{ id: 'lane-1', trackId: 'track-1', parameterId: 'device-1:gain' }]);
        render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);
        const button = screen.getByLabelText(/Remove automation for Gain/i);
        expect(button).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(button);
        expect(mockRemoveAutomationLane).toHaveBeenCalledWith('lane-1');
    });

    it('adds track automation instead of removing a matching clip lane', () => {
        useAutomationLanes([{ id: 'clip-lane', trackId: 'track-1', clipId: 'clip-1', parameterId: 'device-1:gain' }]);

        render(<DeviceParameterControl param={mockParam} device={mockDevice} trackId="track-1" />);
        fireEvent.click(screen.getByLabelText(/Automate Gain/i));

        expect(mockRemoveAutomationLane).not.toHaveBeenCalled();
        expect(mockAddAutomationLane).not.toHaveBeenCalled();
        expect(mockExecuteUserAppAction).toHaveBeenCalledExactlyOnceWith(
            {
                type: 'addAutomationLane',
                payload: expect.objectContaining({
                    trackId: 'track-1',
                    parameterId: 'device-1:gain',
                    parameterName: 'Gain',
                }),
            },
            expect.anything()
        );
    });

    it('creates Inspector menu automation with the stable id of a legacy-named built-in', async () => {
        const track: Track = {
            id: 'track-1',
            name: 'Test Track',
            kind: 'audio',
            muted: false,
            soloed: false,
            armed: false,
            gain: 1,
            pan: 0,
            color: '#ff0000',
            clips: [],
            devices: [{ id: 'device-1', name: 'Crumbs', type: 'cRuMbS', bypassed: false, parameterValues: {} }],
            midiFx: [],
            sends: [],
            frozen: false,
            freezeState: { status: 'unfrozen' },
            parentId: null,
            collapsed: false,
            inputMonitoring: 'auto',
            hidden: false,
            disabled: false,
            height: 100,
            outputId: 'master',
            automationMode: 'read',
            groupId: null,
            soloSafe: false,
            notes: '',
            inputId: null,
            activeAlternativeId: 'alt-1',
            alternatives: [],
            vcaGroupId: null,
            midiOutputTrackId: null,
            followChordTrack: false,
        };
        render(<TrackAutomationSection track={track} />);
        openFoldRows();

        fireEvent.click(screen.getByLabelText('Add automation lane'));
        await act(async () => {
            fireEvent.click(screen.getByRole('menuitem', { name: 'Tune' }));
        });

        expect(mockExecuteUserAppAction).toHaveBeenCalledWith(
            {
                type: 'addAutomationLane',
                payload: expect.objectContaining({
                    trackId: 'track-1',
                    parameterId: 'device-1:tune',
                    parameterName: 'Crumbs: Tune',
                }),
            },
            expect.anything()
        );
    });

    it('should not render automation button for non-automatable parameters', () => {
        const nonAutoParam: DeviceParameterView = { ...mockParam, automatable: false };
        render(<DeviceParameterControl param={nonAutoParam} device={mockDevice} trackId="track-1" />);
        expect(screen.queryByLabelText(/Automate/i)).not.toBeInTheDocument();
    });

    it('should display unit in value display', () => {
        const unitParam: DeviceParameterView = { ...mockParam, unit: '%' };
        render(<DeviceParameterControl param={unitParam} device={mockDevice} trackId="track-1" />);
        expect(screen.getByText(/%/)).toBeInTheDocument();
    });
});
