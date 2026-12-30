/**
 * Automation lane readouts use the resolved descriptor unit rather than
 * treating every non-gain/pan value as a 0..100 percentage.
 *
 * The real AutomationLaneRow, AutomationLaneHeader, formatParameterValue,
 * useAutomationParameterUnit and Arrangement unit resolver run here. The
 * workspace/timeline/transport view stores are doubled; the track, external
 * plugin parameter and plugin scan stores use real `useStore` subscriptions so
 * post-mount metadata changes are observable.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import {
    defaultExternalPluginParameterState,
    defaultPluginScanState,
    type ExternalPluginParameter,
    externalPluginParameterStore,
    pluginScanStore,
    type PluginScanState,
} from '#/modules/PluginHost/stores';
import { playheadPositionRef } from '#/modules/Transport/stores';

import { type AutomationLane } from '../../../../models/AutomationViewTypes';
import { AutomationLaneRow } from '../AutomationLaneRow';

const {
    mockWorkspaceStoreRef,
    mockTimelineEditingStoreRef,
    mockTransportStoreRef,
    mockWorkspaceState,
    mockTimelineEditingState,
    mockTransportState,
} = vi.hoisted(() => ({
    mockWorkspaceStoreRef: {},
    mockTimelineEditingStoreRef: {},
    mockTransportStoreRef: {},
    mockWorkspaceState: { activeTool: 'pointer' },
    mockTimelineEditingState: { snapValue: 1 },
    mockTransportState: { playheadPosition: 0, isPlaying: false },
}));

vi.mock('#/infra/store/useStore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/store/useStore')>();
    const actualUseStore = actual.useStore as (store: unknown, fallback?: unknown) => unknown;
    return {
        useStore: vi.fn((store: unknown, defaultValue?: unknown) => {
            if (store === mockWorkspaceStoreRef) {
                return mockWorkspaceState;
            }
            if (store === mockTimelineEditingStoreRef) {
                return mockTimelineEditingState;
            }
            if (store === mockTransportStoreRef) {
                return mockTransportState;
            }
            return actualUseStore(store, defaultValue);
        }),
    };
});

vi.mock('#/modules/WorkspaceShell/stores', () => ({
    workspaceStore: mockWorkspaceStoreRef,
    defaultWorkspaceState: { activeTool: 'pointer' },
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    timelineEditingStore: mockTimelineEditingStoreRef,
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    transportStore: mockTransportStoreRef,
}));

vi.mock('#/modules/Arrangement/presentations/views', () => ({
    TimelineLaneGrid: () => null,
}));

vi.mock('../../../helpers/automationViewHelpers', () => ({
    LANE_HEIGHT: 120,
    buildCurvePath: vi.fn(() => ''),
}));

const liftedLabel = (container: HTMLElement): Element | null =>
    container.querySelector('[data-point-value-label="lifted"]');

/**
 * Cutoff lane: beat 0 is 440 Hz, beat 4 is 4400 Hz, so the beat-2 midpoint is
 * 2420 Hz ("2.4 kHz"). The last point carries a high value a mouse draw can
 * write; hovering it must show its real unit too.
 */
const cutoffLane: AutomationLane = {
    id: 'lane-filter-cutoff',
    trackId: 'track-1',
    parameterId: 'device-filter:filter-cutoff',
    parameterName: 'Filter → Cutoff',
    minValue: 20,
    maxValue: 20000,
    points: [
        { beat: 0, value: 440, curve: 'linear', tension: 0 },
        { beat: 4, value: 4400, curve: 'linear', tension: 0 },
        { beat: 6, value: 10335.76, curve: 'linear', tension: 0 },
    ],
    objects: [],
    visible: true,
    enabled: true,
    collapsed: false,
};

const laneProps = {
    lane: cutoffLane,
    trackColor: '#ff0000',
    pixelsPerBeat: 12,
    scrollX: 0,
    containerWidth: 800,
};

const externalLane: AutomationLane = {
    ...cutoffLane,
    id: 'lane-plugin-drive',
    parameterId: 'device-plugin:3',
    parameterName: 'Plugin → Drive',
    points: [
        { beat: 0, value: 440, curve: 'linear', tension: 0 },
        { beat: 4, value: 4400, curve: 'linear', tension: 0 },
    ],
};

function externalParameter(overrides: Partial<ExternalPluginParameter> = {}): ExternalPluginParameter {
    return {
        id: 3,
        name: 'Drive',
        value: 440,
        defaultValue: 440,
        minValue: 20,
        maxValue: 20000,
        unit: 'Hz',
        isAutomatable: true,
        displayText: null,
        stepCount: 0,
        isList: false,
        isReadOnly: false,
        ...overrides,
    };
}

function scannedPlugin(
    format: string,
    overrides: Partial<PluginScanState['scannedPlugins'][number]> = {}
): PluginScanState['scannedPlugins'][number] {
    return {
        id: 'plugin-a',
        name: 'Plugin A',
        vendor: 'Vendor',
        format,
        category: 'effect',
        path: '/plugins/plugin-a',
        version: '1.0',
        descriptor_id: 'plugin-a-descriptor',
        num_inputs: 2,
        num_outputs: 2,
        num_parameters: 1,
        has_custom_ui: false,
        ...overrides,
    };
}

function seedExternalPluginTrack(): void {
    const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
    track.devices.push({
        id: 'device-plugin',
        name: 'Plugin',
        type: 'external-plugin',
        bypassed: false,
        parameterValues: {},
        externalPluginId: 'plugin-a',
        externalInstanceId: 'inst-1',
    });
    trackStore.set({ tracks: [track], selectedTrackId: 'track-1', ghostClips: [] });
}

function seedExternalSnapshot(parameters: ExternalPluginParameter[]): void {
    externalPluginParameterStore.set({
        byInstanceId: { 'inst-1': { engineAttached: true, parameters } },
    });
}

describe('AutomationLaneRow descriptor-unit readout', () => {
    let frameCallbacks: FrameRequestCallback[] = [];

    beforeEach(() => {
        frameCallbacks = [];
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            frameCallbacks.push(callback);
            return frameCallbacks.length;
        });
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        mockTransportState.playheadPosition = 0;
        mockTransportState.isPlaying = false;
        playheadPositionRef.current = 0;
        externalPluginParameterStore.set(defaultExternalPluginParameterState);
        pluginScanStore.set(defaultPluginScanState);

        const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
        track.devices.push(
            {
                id: 'device-filter',
                name: 'Filter',
                type: 'builtin-filter',
                bypassed: false,
                parameterValues: { 'filter-cutoff': 440 },
            },
            {
                id: 'device-delay',
                name: 'Delay',
                type: 'builtin-delay',
                bypassed: false,
                parameterValues: { 'delay-time': 250 },
            }
        );
        trackStore.set({ tracks: [track], selectedTrackId: 'track-1', ghostClips: [] });
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        playheadPositionRef.current = 0;
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        externalPluginParameterStore.set(defaultExternalPluginParameterState);
        pluginScanStore.set(defaultPluginScanState);
    });

    it('paints the initial cutoff readout in Hz', () => {
        render(<AutomationLaneRow {...laneProps} />);

        expect(screen.getByText('440 Hz', { ignore: 'text' })).toBeInTheDocument();
        expect(screen.queryByText('44000%')).not.toBeInTheDocument();
    });

    it('paints a non-cutoff descriptor unit through the real resolver (Delay time in ms)', () => {
        const delayLane: AutomationLane = {
            ...cutoffLane,
            id: 'lane-delay-time',
            parameterId: 'device-delay:delay-time',
            parameterName: 'Delay → Time',
            minValue: 1,
            maxValue: 2000,
            points: [
                { beat: 0, value: 250, curve: 'linear', tension: 0 },
                { beat: 4, value: 1000, curve: 'linear', tension: 0 },
            ],
        };

        render(<AutomationLaneRow {...laneProps} lane={delayLane} />);

        expect(screen.getByText('250 ms', { ignore: 'text' })).toBeInTheDocument();
    });

    it('repaints the cutoff readout in kHz when a discrete seek moves the playhead', () => {
        const { rerender } = render(<AutomationLaneRow {...laneProps} />);
        expect(screen.getByText('440 Hz', { ignore: 'text' })).toBeInTheDocument();

        playheadPositionRef.current = 2;
        mockTransportState.playheadPosition = 2;
        act(() => {
            rerender(<AutomationLaneRow {...laneProps} />);
        });

        expect(screen.getByText('2.4 kHz', { ignore: 'text' })).toBeInTheDocument();
    });

    it('updates the cutoff readout from the high-frequency playhead ref while playing', () => {
        mockTransportState.isPlaying = true;
        render(<AutomationLaneRow {...laneProps} />);
        expect(screen.getByText('440 Hz', { ignore: 'text' })).toBeInTheDocument();

        playheadPositionRef.current = 2;
        act(() => {
            frameCallbacks[0]!(1000);
        });

        expect(screen.getByText('2.4 kHz', { ignore: 'text' })).toBeInTheDocument();
    });

    it('formats a fixture point value in Hz on hover', () => {
        const { container } = render(<AutomationLaneRow {...laneProps} />);
        const pointGroups = container.querySelectorAll('[data-auto-point="true"]');
        expect(pointGroups).toHaveLength(3);

        const highPointHitTarget = pointGroups[2]!.querySelector('circle');
        expect(highPointHitTarget).not.toBeNull();
        fireEvent.mouseEnter(highPointHitTarget!);

        expect(liftedLabel(container)).toHaveTextContent('10.3 kHz');
    });

    it('shows the Y-zoom range in Hz and kHz', () => {
        render(<AutomationLaneRow {...laneProps} lane={{ ...cutoffLane, viewMinValue: 20, viewMaxValue: 20000 }} />);

        expect(screen.getByText('Y:20 Hz–20.0 kHz')).toBeInTheDocument();
    });

    it('shows a unitless gain lane Y-zoom range in dB', () => {
        const gainLane: AutomationLane = {
            ...cutoffLane,
            id: 'lane-gain',
            parameterId: 'gain',
            parameterName: 'Volume',
            minValue: 0,
            maxValue: 2,
            viewMinValue: 0.5,
            viewMaxValue: 2,
            points: [{ beat: 0, value: 1, curve: 'linear', tension: 0 }],
        };

        render(<AutomationLaneRow {...laneProps} lane={gainLane} />);

        expect(screen.getByText('0.0 dB', { ignore: 'text' })).toBeInTheDocument();
        expect(screen.getByText('Y:-6.0 dB–6.0 dB')).toBeInTheDocument();
    });

    it('shows a unitless pan lane Y-zoom range in L/R', () => {
        const panLane: AutomationLane = {
            ...cutoffLane,
            id: 'lane-pan',
            parameterId: 'pan',
            parameterName: 'Pan',
            minValue: -1,
            maxValue: 1,
            viewMinValue: -1,
            viewMaxValue: 1,
            points: [{ beat: 0, value: 0, curve: 'linear', tension: 0 }],
        };

        render(<AutomationLaneRow {...laneProps} lane={panLane} />);

        expect(screen.getByText('Y:100L–100R')).toBeInTheDocument();
    });

    it('displays raw values when a non-normalized descriptor parameter has an empty unit', () => {
        const unitlessLane: AutomationLane = {
            ...cutoffLane,
            id: 'lane-filter-resonance',
            parameterId: 'device-filter:filter-resonance',
            parameterName: 'Filter → Resonance',
            minValue: 0.1,
            maxValue: 20,
            points: [
                { beat: 0, value: 0.5, curve: 'linear', tension: 0 },
                { beat: 4, value: 1, curve: 'linear', tension: 0 },
            ],
        };

        render(<AutomationLaneRow {...laneProps} lane={unitlessLane} />);

        expect(screen.getByText('0.5', { ignore: 'text' })).toBeInTheDocument();
        expect(screen.queryByText('50%')).not.toBeInTheDocument();
    });

    it("keeps the percent fallback for a VST3 parameter whose descriptor unit is '%'", () => {
        seedExternalPluginTrack();
        seedExternalSnapshot([
            externalParameter({ value: 0.25, defaultValue: 0.25, minValue: 0, maxValue: 1, unit: '%' }),
        ]);
        pluginScanStore.set({ ...defaultPluginScanState, scannedPlugins: [scannedPlugin('vst3')] });
        const vst3Lane: AutomationLane = {
            ...externalLane,
            id: 'lane-vst3-percent',
            minValue: 0,
            maxValue: 1,
            points: [
                { beat: 0, value: 0.25, curve: 'linear', tension: 0 },
                { beat: 4, value: 0.5, curve: 'linear', tension: 0 },
            ],
        };

        render(<AutomationLaneRow {...laneProps} lane={vst3Lane} />);

        expect(screen.getByText('25%', { ignore: 'text' })).toBeInTheDocument();
        expect(screen.queryByText('0%')).not.toBeInTheDocument();
    });

    it('keeps the percent fallback for a normalized VST3 Hz parameter', () => {
        seedExternalPluginTrack();
        seedExternalSnapshot([
            externalParameter({ value: 0.5, defaultValue: 0.5, minValue: 0, maxValue: 1, unit: 'Hz' }),
        ]);
        pluginScanStore.set({
            ...defaultPluginScanState,
            scannedPlugins: [scannedPlugin('vst3', { id: 'scan-hash', descriptor_id: 'plugin-a' })],
        });
        const vst3Lane: AutomationLane = {
            ...externalLane,
            id: 'lane-vst3-hertz',
            minValue: 0,
            maxValue: 1,
            points: [{ beat: 0, value: 0.5, curve: 'linear', tension: 0 }],
        };

        render(<AutomationLaneRow {...laneProps} lane={vst3Lane} />);

        expect(screen.getByText('50%', { ignore: 'text' })).toBeInTheDocument();
        expect(screen.queryByText('0.5 Hz')).not.toBeInTheDocument();
    });

    it('keeps tiny non-normalized unitless values visible without multiplying by 100', () => {
        const tinyLane: AutomationLane = {
            ...cutoffLane,
            id: 'lane-filter-resonance-tiny',
            parameterId: 'device-filter:filter-resonance',
            parameterName: 'Filter → Resonance',
            minValue: 0.1,
            maxValue: 20,
            points: [
                { beat: 0, value: 0.004, curve: 'linear', tension: 0 },
                { beat: 4, value: 0.126, curve: 'linear', tension: 0 },
            ],
        };

        const { container } = render(<AutomationLaneRow {...laneProps} lane={tinyLane} />);

        expect(screen.getByText('0.004', { ignore: 'text' })).toBeInTheDocument();
        const secondPointHitTarget = container.querySelectorAll('[data-auto-point="true"]')[1]?.querySelector('circle');
        expect(secondPointHitTarget).not.toBeNull();
        fireEvent.mouseEnter(secondPointHitTarget!);
        expect(liftedLabel(container)).toHaveTextContent('0.126');
    });

    it('keeps small normalized VST3 values visible as fractions of a percent', () => {
        seedExternalPluginTrack();
        seedExternalSnapshot([
            externalParameter({ value: 0.004, defaultValue: 0.004, minValue: 0, maxValue: 1, unit: 'Hz' }),
        ]);
        pluginScanStore.set({ ...defaultPluginScanState, scannedPlugins: [scannedPlugin('vst3')] });
        const tinyVst3Lane: AutomationLane = {
            ...externalLane,
            id: 'lane-vst3-tiny',
            minValue: 0,
            maxValue: 1,
            points: [
                { beat: 0, value: 0.004, curve: 'linear', tension: 0 },
                { beat: 4, value: 0.126, curve: 'linear', tension: 0 },
            ],
        };

        const { container } = render(<AutomationLaneRow {...laneProps} lane={tinyVst3Lane} />);

        expect(screen.getByText('0.4%', { ignore: 'text' })).toBeInTheDocument();
        const secondPointHitTarget = container.querySelectorAll('[data-auto-point="true"]')[1]?.querySelector('circle');
        expect(secondPointHitTarget).not.toBeNull();
        fireEvent.mouseEnter(secondPointHitTarget!);
        expect(liftedLabel(container)).toHaveTextContent('12.6%');
    });

    it('updates readout, hover, and Y range when an external plugin snapshot arrives after mount', () => {
        seedExternalPluginTrack();
        pluginScanStore.set({ ...defaultPluginScanState, scannedPlugins: [scannedPlugin('clap')] });
        const { container } = render(
            <AutomationLaneRow {...laneProps} lane={{ ...externalLane, viewMinValue: 20, viewMaxValue: 20000 }} />
        );
        expect(screen.getByText('440', { ignore: 'text' })).toBeInTheDocument();
        expect(screen.getByText('Y:20–20000')).toBeInTheDocument();

        const pointGroups = container.querySelectorAll('[data-auto-point="true"]');
        expect(pointGroups).toHaveLength(2);
        const secondPointHitTarget = pointGroups[1]!.querySelector('circle');
        expect(secondPointHitTarget).not.toBeNull();
        fireEvent.mouseEnter(secondPointHitTarget!);
        expect(liftedLabel(container)).toHaveTextContent('4400');

        act(() => {
            seedExternalSnapshot([externalParameter()]);
        });

        expect(screen.getByText('440 Hz', { ignore: 'text' })).toBeInTheDocument();
        expect(liftedLabel(container)).toHaveTextContent('4.4 kHz');
        expect(screen.getByText('Y:20 Hz–20.0 kHz')).toBeInTheDocument();
        expect(screen.queryByText('440')).not.toBeInTheDocument();
    });

    it('updates the readout when the track store gains the matching device after mount', () => {
        const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
        trackStore.set({ tracks: [track], selectedTrackId: 'track-1', ghostClips: [] });
        render(<AutomationLaneRow {...laneProps} />);
        expect(screen.getByText('440', { ignore: 'text' })).toBeInTheDocument();

        act(() => {
            track.devices.push({
                id: 'device-filter',
                name: 'Filter',
                type: 'builtin-filter',
                bypassed: false,
                parameterValues: { 'filter-cutoff': 440 },
            });
            trackStore.set({ tracks: [track], selectedTrackId: 'track-1', ghostClips: [] });
        });

        expect(screen.getByText('440 Hz', { ignore: 'text' })).toBeInTheDocument();
        expect(screen.queryByText('440')).not.toBeInTheDocument();
    });

    it('rewrites a plain-domain unit when scan metadata identifies VST3', () => {
        seedExternalPluginTrack();
        seedExternalSnapshot([externalParameter()]);
        pluginScanStore.set({ ...defaultPluginScanState, scannedPlugins: [scannedPlugin('clap')] });
        render(<AutomationLaneRow {...laneProps} lane={externalLane} />);
        expect(screen.getByText('440 Hz', { ignore: 'text' })).toBeInTheDocument();

        act(() => {
            pluginScanStore.set({ ...defaultPluginScanState, scannedPlugins: [scannedPlugin('vst3')] });
        });
        expect(screen.getByText('440', { ignore: 'text' })).toBeInTheDocument();
        expect(screen.queryByText('440 Hz')).not.toBeInTheDocument();

        act(() => {
            pluginScanStore.set({ ...defaultPluginScanState, scannedPlugins: [scannedPlugin('clap')] });
        });
        expect(screen.getByText('440 Hz', { ignore: 'text' })).toBeInTheDocument();
    });

    it('keeps painting the live unit after metadata arrives while the playhead is running', () => {
        seedExternalPluginTrack();
        pluginScanStore.set({ ...defaultPluginScanState, scannedPlugins: [scannedPlugin('clap')] });
        mockTransportState.isPlaying = true;
        playheadPositionRef.current = 0;

        render(<AutomationLaneRow {...laneProps} lane={externalLane} />);
        expect(screen.getByText('440', { ignore: 'text' })).toBeInTheDocument();

        act(() => {
            seedExternalSnapshot([externalParameter()]);
        });
        expect(screen.getByText('440 Hz', { ignore: 'text' })).toBeInTheDocument();

        // If parameterUnit is missing from the effect dependencies this callback is the
        // stale loop captured at mount, and its next paint restores '440'.
        const latestFrame = frameCallbacks[frameCallbacks.length - 1];
        expect(latestFrame).toBeDefined();
        act(() => {
            latestFrame!(1000);
        });

        expect(screen.getByText('440 Hz', { ignore: 'text' })).toBeInTheDocument();
        expect(screen.queryByText('440')).not.toBeInTheDocument();
    });

    it('displays Grinder Gain automation on the amp 0-10 scale in tooltip and playhead readout', () => {
        const track = createTrack({ id: 'track-1', name: 'Guitar', kind: 'audio' });
        track.devices.push({
            id: 'device-grinder',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { gain: 6.467 },
        });
        trackStore.set({ tracks: [track], selectedTrackId: 'track-1', ghostClips: [] });

        const grinderGainLane: AutomationLane = {
            ...cutoffLane,
            id: 'lane-grinder-gain',
            parameterId: 'device-grinder:gain',
            parameterName: 'Grinder → Gain',
            minValue: 0,
            maxValue: 10,
            viewMinValue: 2,
            viewMaxValue: 8,
            points: [
                { beat: 0, value: 6.467, curve: 'linear', tension: 0 },
                { beat: 4, value: 3.862, curve: 'linear', tension: 0 },
            ],
        };

        mockTransportState.isPlaying = true;
        const { container } = render(<AutomationLaneRow {...laneProps} lane={grinderGainLane} />);

        expect(screen.getByText('6.467', { ignore: 'text' })).toBeInTheDocument();
        expect(screen.queryByText('646.7%')).not.toBeInTheDocument();
        expect(screen.getByText('Y:2–8')).toBeInTheDocument();
        expect(screen.queryByText('Y:200–800%')).not.toBeInTheDocument();

        const pointGroups = container.querySelectorAll('[data-auto-point="true"]');
        expect(pointGroups).toHaveLength(2);
        const firstPointHitTarget = pointGroups[0]!.querySelector('circle');
        expect(firstPointHitTarget).not.toBeNull();
        fireEvent.mouseEnter(firstPointHitTarget!);
        expect(screen.getAllByText('6.467')).toHaveLength(2);
        expect(screen.queryByText('646.7%')).not.toBeInTheDocument();

        playheadPositionRef.current = 4;
        const latestFrame = frameCallbacks[frameCallbacks.length - 1];
        expect(latestFrame).toBeDefined();
        act(() => {
            latestFrame!(1000);
        });

        expect(screen.getByText('3.862', { ignore: 'text' })).toBeInTheDocument();
        expect(screen.queryByText('386.2%')).not.toBeInTheDocument();
    });
});
