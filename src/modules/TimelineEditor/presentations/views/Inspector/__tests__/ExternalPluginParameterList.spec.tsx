import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type AutomationLane, automationStore } from '#/modules/Automation/stores';
import {
    defaultExternalPluginActivationState,
    defaultExternalPluginParameterState,
    defaultExternalPluginRestoreFailureState,
    defaultPluginScanState,
    type ExternalPluginActivationStatus,
    type ExternalPluginParameter,
    externalPluginActivationStore,
    externalPluginParameterStore,
    externalPluginRestoreFailureStore,
    pluginScanStore,
} from '#/modules/PluginHost/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { type Device } from '../../../../models/TrackViewTypes';
import { ExternalPluginParameterList } from '../ExternalPluginParameterList';

const mockEdit = vi.fn<(input: { instanceId: string; parameterId: number; value: number }) => Promise<void>>();
const mockRefresh = vi.fn<(instanceId: string) => Promise<readonly ExternalPluginParameter[]>>();
const mockFormat = vi.fn<(instanceId: string, paramId: number, value: number) => Promise<string | null>>();
const mockHasRestoreFailure = vi.fn<(instanceId: string) => boolean>();
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return {
        ...actual,
        editExternalPluginParameter: (input: { instanceId: string; parameterId: number; value: number }) =>
            mockEdit(input),
        hasUnresolvedExternalPluginRestoreFailure: (instanceId: string) => mockHasRestoreFailure(instanceId),
        refreshExternalPluginParameters: (instanceId: string) => mockRefresh(instanceId),
        formatExternalPluginParameterValue: (instanceId: string, paramId: number, value: number) =>
            mockFormat(instanceId, paramId, value),
    };
});

const mockReadApplied = vi.fn<(deviceId: string, parameterId: string) => number | undefined>();
/** The scheduler's write sequence the mocked read reports; a test bumps it to say the scheduler wrote. */
let mockWriteSequence = 1;
/** The scheduler write each published parameter object's re-read was issued under, as the contract tags them. */
const mockReadIssues = new WeakMap<object, number>();
vi.mock('#/modules/PluginHost/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/stores')>();
    return {
        ...actual,
        readExternalPluginParameterReadIssue: (parameter: object) => mockReadIssues.get(parameter),
    };
});

vi.mock('#/modules/Transport/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Transport/useCases')>();
    return {
        ...actual,
        readAppliedAutomationValue: (deviceId: string, parameterId: string) => {
            const value = mockReadApplied(deviceId, parameterId);
            return value === undefined ? undefined : { value, writeSequence: mockWriteSequence };
        },
    };
});

const PLUGIN_ID = 'reverb-plugin';
const INSTANCE_ID = 'inst-1';

const device: Device = {
    id: 'device-ext',
    name: 'Reverb',
    type: 'external-plugin',
    bypassed: false,
    parameterValues: {},
    externalPluginId: PLUGIN_ID,
    externalInstanceId: INSTANCE_ID,
};

const parameter = (overrides: Partial<ExternalPluginParameter>): ExternalPluginParameter => ({
    id: 1,
    name: 'Param',
    value: 0.25,
    defaultValue: 0,
    minValue: 0,
    maxValue: 1,
    unit: '',
    isAutomatable: true,
    displayText: null,
    stepCount: 0,
    isList: false,
    isReadOnly: false,
    ...overrides,
});

const seed = (
    parameters: readonly ExternalPluginParameter[],
    options: {
        status?: 'loading' | 'active' | 'error' | 'none';
        message?: string;
        snapshot?: boolean;
        format?: string;
    } = {}
): void => {
    const { status = 'active', message, snapshot = true, format = 'clap' } = options;
    const activation: ExternalPluginActivationStatus = { status: status === 'none' ? 'active' : status };
    if (message) {
        activation.message = message;
    }
    pluginScanStore.set({
        ...defaultPluginScanState,
        scannedPlugins: [
            {
                id: PLUGIN_ID,
                name: 'Reverb',
                vendor: 'Vendor',
                format,
                category: 'effect',
                path: '/plugins/reverb.clap',
                version: '1.0',
                descriptor_id: 'com.vendor.reverb',
                num_inputs: 2,
                num_outputs: 2,
                num_parameters: parameters.length,
                has_custom_ui: true,
            },
        ],
    });
    externalPluginActivationStore.set({
        byInstanceId: status === 'none' ? {} : { [INSTANCE_ID]: activation },
    });
    externalPluginParameterStore.set({
        byInstanceId: snapshot ? { [INSTANCE_ID]: { engineAttached: true, parameters } } : {},
    });
};

/** The promise the nth call to the edit stub returned. */
const sentPromise = (index: number): Promise<void> => {
    const result = mockEdit.mock.results[index];
    if (!result) {
        throw new Error(`The edit stub was not called ${String(index + 1)} times.`);
    }
    return result.value;
};

/** Replaces the store's parameters and returns the objects it put there, as a published re-read does. */
const moveStoreValue = (id: number, name: string, value: number): readonly ExternalPluginParameter[] => {
    const parameters = [parameter({ id, name, value })];
    externalPluginParameterStore.set({
        byInstanceId: {
            [INSTANCE_ID]: { engineAttached: true, parameters },
        },
    });
    return parameters;
};

/**
 * Publishes parameter objects the way a re-read does: tags each with the scheduler write that was latest
 * when the read was issued, which may be earlier than the write sequence at answer time.
 */
const publishTagged = (
    issuedAt: number,
    id: number,
    name: string,
    value: number
): readonly ExternalPluginParameter[] => {
    const parameters = moveStoreValue(id, name, value);
    for (const published of parameters) {
        mockReadIssues.set(published, issuedAt);
    }
    return parameters;
};

const automationLane = (deviceId: string, parameterId: number, clipId?: string): AutomationLane => {
    const lane: AutomationLane = {
        id: `lane-${deviceId}-${String(parameterId)}`,
        trackId: 'track-1',
        parameterId: `${deviceId}:${String(parameterId)}`,
        parameterName: `Param ${String(parameterId)}`,
        points: [],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
    };
    if (clipId !== undefined) {
        lane.clipId = clipId;
    }
    return lane;
};

const setPlaying = (isPlaying: boolean): void => {
    act(() => {
        transportStore.set({ ...defaultTransportState, isPlaying });
    });
};

/** Presses a key on a slider; on a 0 to 1 continuous parameter PageUp adds 0.01 and ArrowRight 0.001. */
const pressKey = (name: string, key: 'ArrowRight' | 'PageUp'): void => {
    fireEvent.keyDown(screen.getByRole('slider', { name }), { key });
};

type FrameCallback = (timestamp: number) => void;
let frameCallbacks = new Map<number, FrameCallback>();
let nextFrameId = 1;
let intersecting = true;
let observerCount = 0;

/** Runs every frame requested so far once, at the given timestamp. */
const runFrame = (timestamp: number): void => {
    const pending = [...frameCallbacks.values()];
    frameCallbacks = new Map();
    act(() => {
        for (const callback of pending) {
            callback(timestamp);
        }
    });
};

class StubIntersectionObserver {
    private readonly callback: IntersectionObserverCallback;

    constructor(callback: IntersectionObserverCallback) {
        observerCount++;
        this.callback = callback;
    }

    observe(target: Element): void {
        this.callback(
            [{ isIntersecting: intersecting, target } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver
        );
    }

    disconnect(): void {}
    unobserve(): void {}
    takeRecords(): IntersectionObserverEntry[] {
        return [];
    }
}

describe('ExternalPluginParameterList', () => {
    beforeEach(() => {
        mockRefresh.mockReset();
        mockRefresh.mockResolvedValue([]);
        mockReadApplied.mockReset();
        mockWriteSequence = 1;
        frameCallbacks = new Map();
        nextFrameId = 1;
        intersecting = true;
        observerCount = 0;
        vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);
        vi.stubGlobal('requestAnimationFrame', (callback: FrameCallback) => {
            const id = nextFrameId++;
            frameCallbacks.set(id, callback);
            return id;
        });
        vi.stubGlobal('cancelAnimationFrame', (id: number) => {
            frameCallbacks.delete(id);
        });
        mockFormat.mockReset();
        // Every row with no snapshot text asks; an unanswered ask keeps rows that do not read the
        // answer from updating state outside act.
        mockFormat.mockReturnValue(new Promise<string | null>(() => {}));
        mockEdit.mockReset();
        mockEdit.mockResolvedValue();
        mockHasRestoreFailure.mockReset();
        mockHasRestoreFailure.mockReturnValue(false);
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        automationStore.set({ lanes: [] });
        transportStore.set(defaultTransportState);
        pluginScanStore.set(defaultPluginScanState);
        externalPluginActivationStore.set(defaultExternalPluginActivationState);
        externalPluginParameterStore.set(defaultExternalPluginParameterState);
        externalPluginRestoreFailureStore.set(defaultExternalPluginRestoreFailureState);
    });

    it('renders a slider with the parameter name and value text as its accessible name and value', () => {
        seed([parameter({ id: 7, name: 'Decay', value: 0.5, unit: 's' })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        const slider = screen.getByRole('slider', { name: 'Decay' });
        expect(slider).toHaveAttribute('aria-valuetext', '0.500 s');
        expect(slider).toHaveAttribute('aria-valuemin', '0');
        expect(slider).toHaveAttribute('aria-valuemax', '1');
        expect(slider).toHaveAttribute('aria-valuenow', '0.5');
    });

    it('renders the parameters of a moved plugin that only its portable id finds', () => {
        seed([parameter({ id: 7, name: 'Decay' })]);

        render(
            <ExternalPluginParameterList
                trackId="track-1"
                device={{ ...device, externalPluginId: 'old-path', externalPluginPortableId: 'clap:com.vendor.reverb' }}
            />
        );

        expect(screen.getByRole('slider', { name: 'Decay' })).toBeInTheDocument();
    });

    it.each([
        { format: 'vst3', expected: '0.004' },
        { format: 'VST3', expected: '0.004' },
        { format: 'clap', expected: '0.004 Hz' },
    ])('shows the $format value as "$expected"', ({ format, expected }) => {
        seed([parameter({ id: 7, name: 'Band', value: 0.004, unit: 'Hz' })], { format });
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        expect(screen.getByRole('slider', { name: 'Band' })).toHaveAttribute('aria-valuetext', expected);
        expect(screen.getByText(expected)).toBeInTheDocument();
    });

    it.each([
        { total: 1, query: '', text: '1 parameter' },
        { total: 3, query: 'param 1', text: '1 of 3 parameters' },
        { total: 3, query: '', text: '3 parameters' },
    ])('reads "$text" for $total parameters filtered by "$query"', ({ total, query, text }) => {
        seed(
            Array.from({ length: total }, (_unused, index) => parameter({ id: index, name: `Param ${String(index)}` }))
        );
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);
        if (query !== '') {
            fireEvent.change(screen.getByRole('searchbox', { name: 'Filter parameters' }), {
                target: { value: query },
            });
        }

        expect(screen.getByText(text)).toBeInTheDocument();
    });

    it('says which rows are on screen while more wait behind Show more', () => {
        seed(Array.from({ length: 128 }, (_unused, index) => parameter({ id: index, name: `Param ${String(index)}` })));
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        expect(screen.getByText('1 to 50 of 128')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Show 50 more' }));
        expect(screen.getByText('1 to 100 of 128')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Show 28 more' }));
        expect(screen.getByText('128 parameters')).toBeInTheDocument();
    });

    it('holds the requested value while the send is in flight and builds the next nudge on it', async () => {
        const settle: Array<{ reject: (error: Error) => void; promise: Promise<void> }> = [];
        mockEdit.mockImplementation(() => {
            let rejectSend: (error: Error) => void = () => {};
            const promise = new Promise<void>((_resolve, reject) => {
                rejectSend = reject;
            });
            settle.push({ reject: rejectSend, promise });
            return promise;
        });
        seed([parameter({ id: 7, name: 'Decay', value: 0.25 })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);
        const slider = screen.getByRole('slider', { name: 'Decay' });

        pressKey('Decay', 'PageUp');
        expect(slider).toHaveAttribute('aria-valuenow', '0.26');
        expect(slider).toHaveAttribute('aria-valuetext', '0.260');

        // One step of an arrow key, taken from the value still in flight.
        pressKey('Decay', 'ArrowRight');
        expect(slider).toHaveAttribute('aria-valuenow', '0.261');
        expect(mockEdit).toHaveBeenCalledTimes(2);
        expect(mockEdit).toHaveBeenLastCalledWith({ instanceId: INSTANCE_ID, parameterId: 7, value: 0.261 });

        // The superseded send settling (and refusing) must not disturb the newer pending value.
        // Awaiting the rejected promise runs after the row's own handlers, which were attached first.
        await act(async () => {
            settle[0]?.reject(new Error('refused'));
            await settle[0]?.promise.catch(() => {});
        });
        expect(slider).toHaveAttribute('aria-valuenow', '0.261');
        expect(screen.queryByText('The plugin refused this change.')).not.toBeInTheDocument();

        // The latest send is refused: the row reverts to the store value and says so.
        await act(async () => {
            settle[1]?.reject(new Error('refused'));
            await settle[1]?.promise.catch(() => {});
        });
        expect(slider).toHaveAttribute('aria-valuenow', '0.25');
        expect(screen.getByText('The plugin refused this change.')).toBeInTheDocument();
    });

    it('keeps the newer pending value when an older send is accepted first', async () => {
        const sends: Array<{ resolve: () => void; promise: Promise<void> }> = [];
        mockEdit.mockImplementation(() => {
            let resolveSend: () => void = () => {};
            const promise = new Promise<void>((resolve) => {
                resolveSend = resolve;
            });
            sends.push({ resolve: resolveSend, promise });
            return promise;
        });
        seed([parameter({ id: 7, name: 'Decay', value: 0.25 })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);
        const slider = screen.getByRole('slider', { name: 'Decay' });
        pressKey('Decay', 'PageUp');
        pressKey('Decay', 'PageUp');

        await act(async () => {
            sends[0]?.resolve();
            await sends[0]?.promise;
        });

        expect(slider).toHaveAttribute('aria-valuenow', '0.27');
    });

    it('drops the pending value once the latest send is accepted and the store has moved', async () => {
        let resolveSend: () => void = () => {};
        let sent: Promise<void> = Promise.resolve();
        mockEdit.mockImplementation(() => {
            sent = new Promise<void>((resolve) => {
                resolveSend = resolve;
            });
            return sent;
        });
        seed([parameter({ id: 7, name: 'Decay', value: 0.25 })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);
        const slider = screen.getByRole('slider', { name: 'Decay' });

        pressKey('Decay', 'PageUp');
        await act(async () => {
            moveStoreValue(7, 'Decay', 0.26);
            resolveSend();
            await sent;
        });
        expect(slider).toHaveAttribute('aria-valuenow', '0.26');
        expect(screen.queryByText('The plugin refused this change.')).not.toBeInTheDocument();

        // With the pending value dropped, the row follows the store again.
        act(() => {
            moveStoreValue(7, 'Decay', 0.9);
        });
        expect(slider).toHaveAttribute('aria-valuenow', '0.9');
    });

    it('sends the keyed value of a slider change to the plugin', async () => {
        seed([parameter({ id: 7, name: 'Decay' })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        pressKey('Decay', 'PageUp');
        await act(async () => {
            await sentPromise(0);
        });

        expect(mockEdit).toHaveBeenCalledExactlyOnceWith({ instanceId: INSTANCE_ID, parameterId: 7, value: 0.26 });
    });

    it('opens no text box on a double click and sends nothing', () => {
        seed([parameter({ id: 7, name: 'Decay' })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Decay' }));

        expect(screen.queryByRole('textbox', { name: 'Decay' })).not.toBeInTheDocument();
        expect(mockEdit).not.toHaveBeenCalled();
    });

    it('draws a range with no finite ends from 0 to 100', () => {
        seed([parameter({ id: 7, name: 'Open', value: 0.5, minValue: Number.NaN, maxValue: Number.NaN })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        const slider = screen.getByRole('slider', { name: 'Open' });
        expect(slider).toHaveAttribute('aria-valuemin', '0');
        expect(slider).toHaveAttribute('aria-valuemax', '100');
    });

    it('renders a stepped two-value parameter as a switch that sends its range ends', async () => {
        seed([parameter({ id: 3, name: 'Freeze', value: 0, stepCount: 1 })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        const toggle = screen.getByRole('switch', { name: 'Freeze' });
        expect(toggle).not.toBeChecked();
        expect(screen.getByText('Off')).toBeInTheDocument();
        await act(async () => {
            fireEvent.click(toggle);
            await sentPromise(0);
        });

        expect(mockEdit).toHaveBeenCalledExactlyOnceWith({ instanceId: INSTANCE_ID, parameterId: 3, value: 1 });
        expect(screen.queryByRole('slider', { name: 'Freeze' })).not.toBeInTheDocument();
    });

    it('shows a switch as checked at the range maximum and unchecked at the minimum', () => {
        seed([parameter({ id: 3, name: 'Freeze', value: 0, stepCount: 1 })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        act(() => {
            externalPluginParameterStore.set({
                byInstanceId: {
                    [INSTANCE_ID]: {
                        engineAttached: true,
                        parameters: [parameter({ id: 3, name: 'Freeze', value: 1, stepCount: 1 })],
                    },
                },
            });
        });
        expect(screen.getByRole('switch', { name: 'Freeze' })).toBeChecked();
        expect(screen.getByText('On')).toBeInTheDocument();

        act(() => {
            externalPluginParameterStore.set({
                byInstanceId: {
                    [INSTANCE_ID]: {
                        engineAttached: true,
                        parameters: [parameter({ id: 3, name: 'Freeze', value: 0, stepCount: 1 })],
                    },
                },
            });
        });
        expect(screen.getByRole('switch', { name: 'Freeze' })).not.toBeChecked();
    });

    it('steps a stepped multi-value parameter by whole values', () => {
        seed([parameter({ id: 4, name: 'Mode', value: 2, maxValue: 7, stepCount: 7, isList: true })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        fireEvent.keyDown(screen.getByRole('slider', { name: 'Mode' }), { key: 'ArrowRight' });

        expect(mockEdit).toHaveBeenCalledExactlyOnceWith({ instanceId: INSTANCE_ID, parameterId: 4, value: 3 });
    });

    it('shows the plugin display text instead of the plain number', () => {
        seed([parameter({ id: 7, name: 'Cutoff', value: 0.43, displayText: '1.20 kHz' })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        expect(screen.getByText('1.20 kHz')).toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Cutoff' })).toHaveAttribute('aria-valuetext', '1.20 kHz');
        expect(mockFormat).not.toHaveBeenCalled();
    });

    it('asks the plugin for the text of a value that mounts with none, as after an edit and a remount', async () => {
        mockFormat.mockResolvedValue('0.75 kHz');
        seed([parameter({ id: 7, name: 'Cutoff', value: 0.75, displayText: null })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        expect(await screen.findByText('0.75 kHz')).toBeInTheDocument();
        expect(mockFormat).toHaveBeenCalledWith(INSTANCE_ID, 7, 0.75);
    });

    it('asks once for a value the plugin has no text for', async () => {
        mockFormat.mockResolvedValue(null);
        seed([parameter({ id: 7, name: 'Cutoff', value: 0.75, displayText: null })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        await waitFor(() => expect(mockFormat).toHaveBeenCalledTimes(1));
        await act(async () => {
            await Promise.resolve();
        });
        expect(mockFormat).toHaveBeenCalledTimes(1);
        expect(screen.getByText('0.750')).toBeInTheDocument();
    });

    it('never asks the plugin for the text of a non-finite value', async () => {
        mockFormat.mockResolvedValue(null);
        seed([parameter({ id: 7, name: 'Cutoff', value: Number.NaN, displayText: null })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        for (let flush = 0; flush < 5; flush++) {
            await act(async () => {
                await Promise.resolve();
            });
        }

        expect(mockFormat).not.toHaveBeenCalled();
    });

    it('disables a read-only parameter and says why', () => {
        seed([
            parameter({ id: 8, name: 'Meter', isReadOnly: true }),
            parameter({ id: 9, name: 'Bypass', stepCount: 1, isReadOnly: true }),
        ]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        const meter = screen.getByRole('slider', { name: 'Meter' });
        expect(meter).toHaveAttribute('data-disabled');
        expect(meter).not.toHaveAttribute('tabindex');
        expect(meter.closest('[data-slot="slider"]')).toHaveAttribute('aria-disabled', 'true');
        expect(meter).toHaveAccessibleDescription('Read-only');
        expect(screen.getByRole('switch', { name: 'Bypass' })).toBeDisabled();

        fireEvent.keyDown(meter, { key: 'ArrowRight' });
        expect(mockEdit).not.toHaveBeenCalled();
    });

    it('asks the plugin for the text of a value it edited to and shows it once it arrives', async () => {
        mockFormat.mockImplementation((_instanceId, _paramId, value) => Promise.resolve(`${String(value)} kHz`));
        // An accepted edit moves the store's value and drops the text that described the old one.
        mockEdit.mockImplementation(({ value }) => {
            moveStoreValue(7, 'Cutoff', value);
            return Promise.resolve();
        });
        seed([parameter({ id: 7, name: 'Cutoff', value: 0.25, displayText: '0.25 kHz' })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        pressKey('Cutoff', 'PageUp');

        expect(await screen.findByText('0.26 kHz')).toBeInTheDocument();
        expect(mockFormat).toHaveBeenCalledWith(INSTANCE_ID, 7, 0.26);
    });

    it('falls back to the plain number until the text arrives', async () => {
        let answer: (text: string | null) => void = () => {};
        mockFormat.mockImplementation(
            () =>
                new Promise<string | null>((resolve) => {
                    answer = resolve;
                })
        );
        mockEdit.mockImplementation(() => new Promise<void>(() => {}));
        seed([parameter({ id: 7, name: 'Cutoff', value: 0.25, displayText: '0.25 kHz' })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        pressKey('Cutoff', 'PageUp');

        expect(screen.getByRole('slider', { name: 'Cutoff' })).toHaveAttribute('aria-valuetext', '0.260');
        await act(async () => {
            answer('the plugin text');
            await Promise.resolve();
        });
        expect(screen.getByRole('slider', { name: 'Cutoff' })).toHaveAttribute('aria-valuetext', 'the plugin text');
    });

    it('drops an answer for a value the row no longer shows and asks for the one it shows now', async () => {
        const answers = new Map<number, (text: string | null) => void>();
        mockFormat.mockImplementation(
            (_instanceId, _paramId, value) =>
                new Promise<string | null>((resolve) => {
                    answers.set(value, resolve);
                })
        );
        mockEdit.mockImplementation(() => new Promise<void>(() => {}));
        seed([parameter({ id: 7, name: 'Cutoff', value: 0.25, displayText: '0.25 kHz' })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);
        const slider = screen.getByRole('slider', { name: 'Cutoff' });

        pressKey('Cutoff', 'PageUp');
        pressKey('Cutoff', 'PageUp');
        await act(async () => {
            answers.get(0.26)?.('the older text');
            await Promise.resolve();
        });

        expect(slider).toHaveAttribute('aria-valuetext', '0.270');
        expect(screen.queryByText('the older text')).not.toBeInTheDocument();
        await waitFor(() => expect(mockFormat).toHaveBeenCalledWith(INSTANCE_ID, 7, 0.27));
        await act(async () => {
            answers.get(0.27)?.('the newer text');
            await Promise.resolve();
        });
        expect(slider).toHaveAttribute('aria-valuetext', 'the newer text');
    });

    it('shows a value patched into the store, as a vendor-editor edit would', () => {
        seed([parameter({ id: 7, name: 'Decay', value: 0.25 })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        act(() => {
            externalPluginParameterStore.set({
                byInstanceId: {
                    [INSTANCE_ID]: {
                        engineAttached: true,
                        parameters: [parameter({ id: 7, name: 'Decay', value: 0.9 })],
                    },
                },
            });
        });

        expect(screen.getByRole('slider', { name: 'Decay' })).toHaveAttribute('aria-valuenow', '0.9');
        expect(screen.getByRole('slider', { name: 'Decay' })).toHaveAttribute('aria-valuetext', '0.900');
    });

    it('follows a rescan that replaces the parameter list', () => {
        seed([parameter({ id: 1, name: 'Old' })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        act(() => {
            externalPluginParameterStore.set({
                byInstanceId: {
                    [INSTANCE_ID]: { engineAttached: true, parameters: [parameter({ id: 2, name: 'New' })] },
                },
            });
        });

        expect(screen.getByRole('slider', { name: 'New' })).toBeInTheDocument();
        expect(screen.queryByRole('slider', { name: 'Old' })).not.toBeInTheDocument();
    });

    it('mounts one page of a 2,000-parameter plugin and adds the next on Show more', () => {
        seed(
            Array.from({ length: 2000 }, (_unused, index) => parameter({ id: index, name: `Param ${String(index)}` }))
        );
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        expect(screen.getAllByRole('slider')).toHaveLength(50);
        expect(screen.getByText('1 to 50 of 2000')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Show 50 more' }));

        expect(screen.getAllByRole('slider')).toHaveLength(100);
    });

    it('narrows the list by name, reports the count, and returns to the first page when the filter changes', () => {
        seed(Array.from({ length: 200 }, (_unused, index) => parameter({ id: index, name: `Band ${String(index)}` })));
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);
        fireEvent.click(screen.getByRole('button', { name: 'Show 50 more' }));
        expect(screen.getAllByRole('slider')).toHaveLength(100);

        fireEvent.change(screen.getByRole('searchbox', { name: 'Filter parameters' }), {
            target: { value: 'band 19' },
        });

        // "Band 19" and "Band 190".."Band 199"
        expect(screen.getAllByRole('slider')).toHaveLength(11);
        expect(screen.getByText('11 of 200 parameters')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Show \d+ more$/ })).not.toBeInTheDocument();
    });

    it('returns to one page when a filter that still matches many rows replaces a longer page', () => {
        seed(Array.from({ length: 200 }, (_unused, index) => parameter({ id: index, name: `Band ${String(index)}` })));
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);
        fireEvent.click(screen.getByRole('button', { name: 'Show 50 more' }));
        expect(screen.getAllByRole('slider')).toHaveLength(100);

        fireEvent.change(screen.getByRole('searchbox', { name: 'Filter parameters' }), {
            target: { value: 'band' },
        });

        expect(screen.getAllByRole('slider')).toHaveLength(50);
    });

    it('moves focus to the first revealed control when Show more is used', () => {
        seed(Array.from({ length: 60 }, (_unused, index) => parameter({ id: index, name: `Param ${String(index)}` })));
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);
        const showMore = screen.getByRole('button', { name: 'Show 10 more' });
        showMore.focus();

        fireEvent.click(showMore);
        runFrame(0);

        expect(screen.queryByRole('button', { name: /^Show \d+ more$/ })).not.toBeInTheDocument();
        expect(document.activeElement).toBe(screen.getByRole('slider', { name: 'Param 50' }));
    });

    it('moves focus to a first revealed control that is a switch', () => {
        seed(
            Array.from({ length: 51 }, (_unused, index) =>
                parameter({ id: index, name: `Param ${String(index)}`, stepCount: index === 50 ? 1 : 0 })
            )
        );
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        fireEvent.click(screen.getByRole('button', { name: 'Show 1 more' }));
        runFrame(0);

        expect(document.activeElement).toBe(screen.getByRole('switch', { name: 'Param 50' }));
    });

    it.each([
        { control: 'slider', stepCount: 0 },
        { control: 'switch', stepCount: 1 },
    ])('moves focus past a read-only first revealed $control to the next one', ({ control, stepCount }) => {
        seed(
            Array.from({ length: 52 }, (_unused, index) =>
                parameter({ id: index, name: `Param ${String(index)}`, stepCount, isReadOnly: index === 50 })
            )
        );
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        fireEvent.click(screen.getByRole('button', { name: 'Show 2 more' }));
        runFrame(0);

        expect(document.activeElement).toBe(screen.getByRole(control, { name: 'Param 51' }));
    });

    it('moves focus to the enclosing group when the last Show more reveals only read-only rows', () => {
        seed(
            Array.from({ length: 52 }, (_unused, index) =>
                parameter({ id: index, name: `Param ${String(index)}`, isReadOnly: index >= 50 })
            )
        );
        render(
            <div role="group" tabIndex={-1}>
                <ExternalPluginParameterList trackId="track-1" device={device} />
            </div>
        );
        const showMore = screen.getByRole('button', { name: 'Show 2 more' });
        showMore.focus();

        fireEvent.click(showMore);
        runFrame(0);

        expect(screen.queryByRole('button', { name: /^Show \d+ more$/ })).not.toBeInTheDocument();
        expect(document.activeElement).toBe(screen.getByRole('group'));
    });

    it('keeps focus on Show more when a non-last page reveals only read-only rows', () => {
        seed(
            Array.from({ length: 120 }, (_unused, index) =>
                parameter({ id: index, name: `Param ${String(index)}`, isReadOnly: index >= 50 && index < 100 })
            )
        );
        render(
            <div role="group" tabIndex={-1}>
                <ExternalPluginParameterList trackId="track-1" device={device} />
            </div>
        );
        const showMore = screen.getByRole('button', { name: 'Show 50 more' });
        showMore.focus();

        fireEvent.click(showMore);
        runFrame(0);

        expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Show 20 more' }));
    });

    it('shows an inline error on the row when the plugin refuses the change', async () => {
        mockEdit.mockRejectedValue(new Error('refused'));
        seed([parameter({ id: 7, name: 'Decay' }), parameter({ id: 8, name: 'Mix' })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        pressKey('Decay', 'PageUp');
        await act(async () => {
            await sentPromise(0).catch(() => {});
        });

        const row = screen.getByTestId('external-parameter-7');
        expect(within(row).getByText('The plugin refused this change.')).toBeInTheDocument();
        const otherRow = screen.getByTestId('external-parameter-8');
        expect(within(otherRow).queryByText('The plugin refused this change.')).not.toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Decay' })).toHaveAttribute('aria-valuenow', '0.25');
    });

    it('announces a refusal in a live region that exists before any edit, and clears it on the next edit', async () => {
        mockEdit.mockRejectedValueOnce(new Error('refused'));
        seed([parameter({ id: 7, name: 'Decay' })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);
        const region = screen.getByTestId('parameter-announcements');
        expect(region).toHaveAttribute('role', 'status');
        expect(region).toHaveTextContent('');

        pressKey('Decay', 'PageUp');
        await act(async () => {
            await sentPromise(0).catch(() => {});
        });
        expect(screen.getByTestId('parameter-announcements')).toBe(region);
        expect(region).toHaveTextContent('Decay: The plugin refused this change.');
        expect(screen.getByText('The plugin refused this change.')).toBeInTheDocument();

        pressKey('Decay', 'PageUp');
        await act(async () => {
            await sentPromise(1);
        });
        expect(screen.queryByText('The plugin refused this change.')).not.toBeInTheDocument();
        expect(region).toHaveTextContent('');
    });

    it('warns that edits will not be saved while the state restore failure stands', () => {
        mockHasRestoreFailure.mockReturnValue(true);
        seed([parameter({ id: 7, name: 'Decay' })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        expect(screen.getByText(/will not be saved with the project/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Replace saved state…' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    });

    it('shows the restore warning without remounting when the failure is marked while the list is open', () => {
        seed([parameter({ id: 7, name: 'Decay' })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);
        expect(screen.queryByText(/will not be saved with the project/)).not.toBeInTheDocument();

        // The marker set is plain memory; production announces a change by bumping the store's version.
        act(() => {
            mockHasRestoreFailure.mockReturnValue(true);
            externalPluginRestoreFailureStore.update((state) => ({
                version: (state ?? defaultExternalPluginRestoreFailureState).version + 1,
            }));
        });

        expect(screen.getByText(/will not be saved with the project/)).toBeInTheDocument();
    });

    it('shows no restore warning for a healthy instance', () => {
        seed([parameter({ id: 7, name: 'Decay' })]);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        expect(screen.queryByText(/will not be saved with the project/)).not.toBeInTheDocument();
    });

    it.each([
        {
            name: 'loading',
            options: { status: 'loading' as const, snapshot: false },
            text: 'Loading Reverb…',
        },
        {
            name: 'failed',
            options: { status: 'error' as const, message: 'bad binary', snapshot: false },
            text: 'Reverb could not be started: bad binary',
        },
        {
            name: 'failed with no reason',
            options: { status: 'error' as const, snapshot: false },
            text: 'Reverb could not be started.',
        },
        {
            name: 'unread',
            options: { status: 'active' as const, snapshot: false },
            text: 'Reading this plugin’s parameters…',
        },
        {
            name: 'not loaded',
            options: { status: 'none' as const, snapshot: false },
            text: 'This plugin is not loaded, so its parameters are not listed.',
        },
        {
            name: 'parameterless',
            options: { status: 'active' as const },
            text: 'This plugin has no parameters.',
        },
    ])('shows why nothing is listed for a $name plugin', ({ options, text }) => {
        seed([], options);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        expect(screen.getByText(text)).toBeInTheDocument();
        expect(screen.queryByRole('slider')).not.toBeInTheDocument();
        expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    });

    it('shows why a plugin that is not among the scanned ones did not load', () => {
        const message =
            'Reverb (CLAP) is not among the scanned plugins. Its settings are kept in the project. ' +
            'Install it and scan plugin folders. Plugin com.vendor.reverb is not in the plugin registry.';
        seed([], { status: 'error', message, snapshot: false });
        pluginScanStore.set(defaultPluginScanState);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        expect(screen.getByText(`Reverb could not be started: ${message}`)).toBeVisible();
    });

    it.each(['loading', 'active'] as const)('says an %s instance with no scanned plugin is not loaded', (status) => {
        seed([], { status, snapshot: false });
        pluginScanStore.set(defaultPluginScanState);
        render(<ExternalPluginParameterList trackId="track-1" device={device} />);

        expect(screen.getByText('This plugin is not loaded, so its parameters are not listed.')).toBeVisible();
    });

    describe('following automation', () => {
        const seedAutomated = (): void => {
            seed([parameter({ id: 7, name: 'Decay', value: 0.25 }), parameter({ id: 8, name: 'Mix', value: 0.25 })]);
            automationStore.set({ lanes: [automationLane(device.id, 7)] });
        };

        it('marks only a parameter that a lane on this device drives', () => {
            seed([
                parameter({ id: 7, name: 'Decay' }),
                parameter({ id: 8, name: 'Mix' }),
                parameter({ id: 9, name: 'Size' }),
            ]);
            automationStore.set({
                lanes: [automationLane(device.id, 7, 'clip-1'), automationLane('other-device', 8)],
            });
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);

            expect(screen.getByTestId('external-parameter-7')).toHaveAttribute('data-automated', 'true');
            expect(screen.getByRole('slider', { name: 'Decay' })).toHaveAccessibleDescription('Automated');
            for (const [id, name] of [
                [8, 'Mix'],
                [9, 'Size'],
            ] as const) {
                expect(screen.getByTestId(`external-parameter-${String(id)}`)).not.toHaveAttribute('data-automated');
                expect(screen.getByRole('slider', { name })).not.toHaveAccessibleDescription('Automated');
            }
        });

        it('describes an automated read-only parameter as both automated and read-only', () => {
            seed([parameter({ id: 7, name: 'Decay', value: 0.25, isReadOnly: true })]);
            automationStore.set({ lanes: [automationLane(device.id, 7)] });
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);

            expect(screen.getByRole('slider', { name: 'Decay' })).toHaveAccessibleDescription(
                expect.stringMatching(/^(?=.*\bAutomated\b)(?=.*\bRead-only\b)/)
            );
        });

        it('moves an automated row with the delivered value without announcing each step', () => {
            seedAutomated();
            setPlaying(true);
            mockReadApplied.mockReturnValue(0.5);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);
            const slider = screen.getByRole('slider', { name: 'Decay' });

            runFrame(0);
            expect(slider).toHaveAttribute('aria-valuenow', '0.5');
            expect(slider).toHaveAttribute('aria-valuetext', 'Following automation');
            expect(within(screen.getByTestId('external-parameter-7')).getByText('0.500')).toBeInTheDocument();
            expect(
                within(screen.getByTestId('external-parameter-7')).getByText('Following automation')
            ).toBeInTheDocument();
            expect(mockReadApplied).toHaveBeenCalledWith(device.id, '7');

            mockReadApplied.mockReturnValue(0.75);
            runFrame(10);
            expect(slider).toHaveAttribute('aria-valuenow', '0.5');

            runFrame(50);
            expect(slider).toHaveAttribute('aria-valuenow', '0.75');
            expect(slider).toHaveAttribute('aria-valuetext', 'Following automation');
            expect(within(screen.getByTestId('external-parameter-7')).getByText('0.750')).toBeInTheDocument();
        });

        it('asks no text while following and asks once for the settled value when following ends', async () => {
            mockFormat.mockImplementation((_instanceId, _paramId, value) => Promise.resolve(`${String(value)} dB`));
            seedAutomated();
            setPlaying(true);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);
            // Mounting asks for the snapshot's own value before any lane value is delivered.
            mockFormat.mockClear();

            for (const [timestamp, applied] of [
                [0, 0.5],
                [50, 0.75],
                [100, 0.6],
            ] as const) {
                mockReadApplied.mockReturnValue(applied);
                runFrame(timestamp);
                await act(async () => {
                    await Promise.resolve();
                });
            }
            expect(screen.getByRole('slider', { name: 'Decay' })).toHaveAttribute('aria-valuenow', '0.6');
            expect(mockFormat.mock.calls.filter(([, paramId]) => paramId === 7)).toEqual([]);

            setPlaying(false);

            expect(await screen.findByText('0.6 dB')).toBeInTheDocument();
            expect(mockFormat.mock.calls.filter(([, paramId]) => paramId === 7)).toEqual([[INSTANCE_ID, 7, 0.6]]);
        });

        it('does not read or move a row that is scrolled out of view', () => {
            seedAutomated();
            setPlaying(true);
            intersecting = false;
            mockReadApplied.mockReturnValue(0.5);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);

            runFrame(0);
            runFrame(50);

            expect(mockReadApplied).not.toHaveBeenCalledWith(device.id, '7');
            expect(screen.getByRole('slider', { name: 'Decay' })).toHaveAttribute('aria-valuenow', '0.25');
        });

        it('never reads for an unautomated row', () => {
            seed([parameter({ id: 7, name: 'Decay', value: 0.25 })]);
            setPlaying(true);
            mockReadApplied.mockReturnValue(0.5);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);

            runFrame(0);
            runFrame(50);

            expect(mockReadApplied).not.toHaveBeenCalled();
            expect(screen.getByRole('slider', { name: 'Decay' })).toHaveAttribute('aria-valuenow', '0.25');
        });

        it('re-reads the plugin on stop and holds the last followed value until the parameters are replaced', () => {
            seedAutomated();
            setPlaying(true);
            mockReadApplied.mockReturnValue(0.5);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);
            runFrame(0);
            expect(mockRefresh).not.toHaveBeenCalled();

            setPlaying(false);

            expect(mockRefresh).toHaveBeenCalledExactlyOnceWith(INSTANCE_ID);
            const slider = screen.getByRole('slider', { name: 'Decay' });
            expect(slider).toHaveAttribute('aria-valuenow', '0.5');
            expect(slider).toHaveAttribute('aria-valuetext', '0.500');

            act(() => {
                moveStoreValue(7, 'Decay', 0.8);
            });
            expect(slider).toHaveAttribute('aria-valuenow', '0.8');
            expect(slider).toHaveAttribute('aria-valuetext', '0.800');
        });

        it('keeps the value the scheduler delivered on the next play over a re-read issued before that write', async () => {
            let releaseRead: () => void = () => {};
            const readGate = new Promise<void>((resolve) => {
                releaseRead = resolve;
            });
            let refreshDone: Promise<readonly ExternalPluginParameter[]> = Promise.resolve([]);
            mockRefresh.mockImplementation(() => {
                const issuedAt = mockWriteSequence;
                refreshDone = (async () => {
                    await readGate;
                    return publishTagged(issuedAt, 7, 'Decay', 0.9);
                })();
                return refreshDone;
            });
            seedAutomated();
            setPlaying(true);
            mockReadApplied.mockReturnValue(0.5);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);
            runFrame(0);
            setPlaying(false);
            expect(mockRefresh).toHaveBeenCalledTimes(1);

            // Play again before the host answers: the scheduler rewrites the flat lane's 0.5.
            mockWriteSequence = 2;
            setPlaying(true);
            runFrame(50);
            await act(async () => {
                releaseRead();
                await refreshDone;
            });
            runFrame(100);
            runFrame(150);

            const slider = screen.getByRole('slider', { name: 'Decay' });
            expect(slider).toHaveAttribute('aria-valuenow', '0.5');
            expect(slider).toHaveAttribute('aria-valuetext', 'Following automation');
        });

        it('shows a user edit made after a stale re-read landed during play', async () => {
            let releaseRead: () => void = () => {};
            const readGate = new Promise<void>((resolve) => {
                releaseRead = resolve;
            });
            let refreshDone: Promise<readonly ExternalPluginParameter[]> = Promise.resolve([]);
            mockRefresh.mockImplementation(() => {
                const issuedAt = mockWriteSequence;
                refreshDone = (async () => {
                    await readGate;
                    return publishTagged(issuedAt, 7, 'Decay', 0.9);
                })();
                return refreshDone;
            });
            seedAutomated();
            setPlaying(true);
            mockReadApplied.mockReturnValue(0.5);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);
            runFrame(0);
            setPlaying(false);
            mockWriteSequence = 2;
            setPlaying(true);
            runFrame(50);
            await act(async () => {
                releaseRead();
                await refreshDone;
            });
            runFrame(100);

            act(() => {
                moveStoreValue(7, 'Decay', 0.3);
            });
            runFrame(150);
            runFrame(200);

            const slider = screen.getByRole('slider', { name: 'Decay' });
            expect(slider).toHaveAttribute('aria-valuenow', '0.3');
            expect(slider).toHaveAttribute('aria-valuetext', '0.300');
        });

        it('shows the plugin value when the re-read was issued at the latest scheduler write and answers differently', () => {
            seedAutomated();
            setPlaying(true);
            mockReadApplied.mockReturnValue(0.5);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);
            runFrame(0);
            setPlaying(false);

            // No scheduler write came after the re-read was issued, so its answer is the plugin's current value.
            const issuedAt = mockWriteSequence;
            act(() => {
                publishTagged(issuedAt, 7, 'Decay', 0.9);
            });
            setPlaying(true);
            runFrame(50);
            runFrame(100);

            const slider = screen.getByRole('slider', { name: 'Decay' });
            expect(slider).toHaveAttribute('aria-valuenow', '0.9');
            expect(slider).toHaveAttribute('aria-valuetext', '0.900');
        });

        it('keeps the delivered value over the answer to a re-read the list did not issue', () => {
            seedAutomated();
            setPlaying(true);
            mockReadApplied.mockReturnValue(0.5);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);
            runFrame(0);
            setPlaying(false);
            // Another surface (the automation panel, a rescan) issues its own re-read now.
            const issuedAt = mockWriteSequence;

            // Play again: the scheduler rewrites the flat lane's 0.5 before the host answers.
            mockWriteSequence = 2;
            setPlaying(true);
            runFrame(50);
            act(() => {
                publishTagged(issuedAt, 7, 'Decay', 0.9);
            });
            runFrame(100);
            runFrame(150);

            const slider = screen.getByRole('slider', { name: 'Decay' });
            expect(slider).toHaveAttribute('aria-valuenow', '0.5');
            expect(slider).toHaveAttribute('aria-valuetext', 'Following automation');
        });

        it('never publishes a followed value as a plugin edit', () => {
            seedAutomated();
            setPlaying(true);
            mockReadApplied.mockReturnValue(0.5);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);

            runFrame(0);
            mockReadApplied.mockReturnValue(0.75);
            runFrame(50);
            setPlaying(false);

            expect(screen.getByRole('slider', { name: 'Decay' })).toHaveAttribute('aria-valuenow', '0.75');
            expect(mockEdit).not.toHaveBeenCalled();
        });

        it('sends a user edit on an automated row and shows it while the send is pending, then follows again', async () => {
            let resolveSend: () => void = () => {};
            let sent: Promise<void> = Promise.resolve();
            mockEdit.mockImplementation(() => {
                sent = new Promise<void>((resolve) => {
                    resolveSend = resolve;
                });
                return sent;
            });
            seedAutomated();
            setPlaying(true);
            mockReadApplied.mockReturnValue(0.5);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);
            runFrame(0);
            const slider = screen.getByRole('slider', { name: 'Decay' });

            pressKey('Decay', 'PageUp');

            expect(mockEdit).toHaveBeenCalledExactlyOnceWith({ instanceId: INSTANCE_ID, parameterId: 7, value: 0.51 });
            expect(slider).toHaveAttribute('aria-valuenow', '0.51');
            expect(slider).toHaveAttribute('aria-valuetext', '0.510');

            await act(async () => {
                resolveSend();
                await sent;
            });
            expect(slider).toHaveAttribute('aria-valuenow', '0.5');
            expect(slider).toHaveAttribute('aria-valuetext', 'Following automation');
        });

        it('keeps the visible Following automation line mounted while a user edit is pending', async () => {
            let resolveSend: () => void = () => {};
            let sent: Promise<void> = Promise.resolve();
            mockEdit.mockImplementation(() => {
                sent = new Promise<void>((resolve) => {
                    resolveSend = resolve;
                });
                return sent;
            });
            seedAutomated();
            setPlaying(true);
            mockReadApplied.mockReturnValue(0.5);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);
            runFrame(0);
            const row = screen.getByTestId('external-parameter-7');
            const slider = screen.getByRole('slider', { name: 'Decay' });
            const line = within(row).getByText('Following automation');

            pressKey('Decay', 'PageUp');

            expect(slider).toHaveAttribute('aria-valuetext', '0.510');
            expect(within(row).getByText('Following automation')).toBe(line);

            await act(async () => {
                resolveSend();
                await sent;
            });
        });

        it('shows the real value once a lane stops delivering, keeping the last delivered number', () => {
            seedAutomated();
            setPlaying(true);
            mockReadApplied.mockReturnValue(0.5);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);
            runFrame(0);
            const slider = screen.getByRole('slider', { name: 'Decay' });
            expect(slider).toHaveAttribute('aria-valuetext', 'Following automation');

            mockReadApplied.mockReturnValue(undefined);
            runFrame(50);

            expect(slider).toHaveAttribute('aria-valuenow', '0.5');
            expect(slider).toHaveAttribute('aria-valuetext', '0.500');
        });

        it('shows the value the scheduler rewrites on the next play over an edit made while stopped', () => {
            seedAutomated();
            setPlaying(true);
            mockReadApplied.mockReturnValue(0.5);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);
            runFrame(0);
            setPlaying(false);

            act(() => {
                moveStoreValue(7, 'Decay', 0.9);
            });
            const slider = screen.getByRole('slider', { name: 'Decay' });
            expect(slider).toHaveAttribute('aria-valuenow', '0.9');

            // Play start rewrites the flat lane's 0.5 into the plugin: same number, new write.
            mockWriteSequence = 2;
            setPlaying(true);
            runFrame(50);

            expect(slider).toHaveAttribute('aria-valuenow', '0.5');
            expect(slider).toHaveAttribute('aria-valuetext', 'Following automation');
        });

        it('keeps an accepted user edit over an unchanged delivered value until the lane moves', async () => {
            let resolveSend: () => void = () => {};
            let sent: Promise<void> = Promise.resolve();
            mockEdit.mockImplementation(() => {
                sent = new Promise<void>((resolve) => {
                    resolveSend = resolve;
                });
                return sent;
            });
            seedAutomated();
            setPlaying(true);
            mockReadApplied.mockReturnValue(0.5);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);
            runFrame(0);
            const slider = screen.getByRole('slider', { name: 'Decay' });

            pressKey('Decay', 'PageUp');
            await act(async () => {
                moveStoreValue(7, 'Decay', 0.51);
                resolveSend();
                await sent;
            });
            runFrame(50);
            runFrame(100);
            expect(slider).toHaveAttribute('aria-valuenow', '0.51');
            expect(slider).toHaveAttribute('aria-valuetext', '0.510');

            mockReadApplied.mockReturnValue(0.6);
            mockWriteSequence = 2;
            runFrame(150);
            runFrame(200);
            expect(slider).toHaveAttribute('aria-valuenow', '0.6');
            expect(slider).toHaveAttribute('aria-valuetext', 'Following automation');
        });

        it('keeps the followed value when an unrelated parameter is patched', () => {
            const decay = parameter({ id: 7, name: 'Decay', value: 0.25 });
            const mix = parameter({ id: 8, name: 'Mix', value: 0.25 });
            seed([decay, mix]);
            automationStore.set({ lanes: [automationLane(device.id, 7)] });
            setPlaying(true);
            mockReadApplied.mockReturnValue(0.5);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);
            runFrame(0);

            act(() => {
                externalPluginParameterStore.set({
                    byInstanceId: {
                        [INSTANCE_ID]: { engineAttached: true, parameters: [decay, { ...mix, value: 0.9 }] },
                    },
                });
            });
            runFrame(50);

            const slider = screen.getByRole('slider', { name: 'Decay' });
            expect(slider).toHaveAttribute('aria-valuenow', '0.5');
            expect(slider).toHaveAttribute('aria-valuetext', 'Following automation');
            expect(screen.getByRole('slider', { name: 'Mix' })).toHaveAttribute('aria-valuenow', '0.9');
        });

        it('holds the followed value and re-reads the plugin when the last lane is removed', () => {
            seedAutomated();
            setPlaying(true);
            mockReadApplied.mockReturnValue(0.8);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);
            runFrame(0);
            setPlaying(false);
            expect(mockRefresh).toHaveBeenCalledTimes(1);

            act(() => {
                automationStore.set({ lanes: [] });
            });

            const slider = screen.getByRole('slider', { name: 'Decay' });
            expect(slider).toHaveAttribute('aria-valuenow', '0.8');
            expect(mockRefresh).toHaveBeenCalledTimes(2);

            act(() => {
                moveStoreValue(7, 'Decay', 0.3);
            });
            expect(slider).toHaveAttribute('aria-valuenow', '0.3');
        });

        it('never re-reads a plugin that never had automation when playback starts and stops', () => {
            seed([parameter({ id: 7, name: 'Decay', value: 0.25 })]);
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);

            setPlaying(true);
            setPlaying(false);

            expect(mockRefresh).not.toHaveBeenCalled();
        });

        it('observes visibility only for automated rows', () => {
            seed([
                parameter({ id: 7, name: 'Decay' }),
                parameter({ id: 8, name: 'Mix' }),
                parameter({ id: 9, name: 'Size' }),
            ]);
            automationStore.set({ lanes: [automationLane(device.id, 7)] });
            render(<ExternalPluginParameterList trackId="track-1" device={device} />);

            expect(observerCount).toBe(1);
        });
    });
});
