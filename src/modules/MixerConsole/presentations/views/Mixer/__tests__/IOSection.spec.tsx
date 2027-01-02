import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { nativeClapAuxReturnStatusStore } from '#/modules/AudioEngine/stores';
import { executeAppAction, executeUserAppAction } from '#/modules/Command/useCases';
import { defaultPluginScanState, pluginScanStore } from '#/modules/PluginHost/stores';
import { listClapAuxOutputs, listVst3AuxOutputs } from '#/modules/PluginHost/useCases';
import { readClapAuxReturnWitness } from '#/modules/Routing/stores';
import {
    rememberClapAuxReturnWitness,
    resetClapAuxReturnWitnesses,
    restoreClapAuxReturnFromProject,
} from '#/modules/Routing/useCases';
import { defaultTransportState, recordingStartStore, transportStore } from '#/modules/Transport/stores';

import { IOSection } from '../IOSection';

import type { Track } from '../../../../models/TrackViewTypes';

const mocks = vi.hoisted(() => ({
    tracks: [] as Track[],
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppAction: vi.fn(),
    executeUserAppAction: vi.fn(),
}));

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    listClapAuxOutputs: vi.fn(),
    listVst3AuxOutputs: vi.fn(),
}));

vi.mock('../../../hooks/useTracks', () => ({
    useTracks: () => ({ tracks: mocks.tracks, selectedTrackId: null }),
}));

const baseTrack: Track = {
    id: 'track-1',
    name: 'Track 1',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    color: '#ff0000',
    clips: [],
    devices: [],
    sends: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 80,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'alt-1',
    alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
    midiFx: [],
};

const makeBus = (overrides: Partial<Track> = {}): Track => ({
    ...baseTrack,
    id: 'bus-1',
    kind: 'bus',
    name: 'Bus',
    ...overrides,
});

function seedAuxReturnTracks() {
    const source = createTrack({ id: 'keys', name: 'Keys', kind: 'midi', withoutDefaultDevice: true });
    const device = {
        id: 'instrument',
        name: 'Harness',
        type: 'external-plugin',
        bypassed: false,
        parameterValues: {},
        externalPluginId: 'clap-harness',
        externalInstanceId: 'loaded',
    };
    const bus = createTrack({ id: 'bus-1', name: 'Bus', kind: 'bus' });
    const loadSource = (instanceId: string) => {
        const tracks = [{ ...source, devices: [{ ...device, externalInstanceId: instanceId }] }, bus];
        mocks.tracks = tracks;
        trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
    };
    loadSource('loaded');
    return { bus, loadSource };
}

function seedVst3AuxReturnTracks() {
    const source = createTrack({ id: 'keys', name: 'Keys', kind: 'midi', withoutDefaultDevice: true });
    const device = {
        id: 'instrument',
        name: 'VST3 Harness',
        type: 'external-plugin',
        bypassed: false,
        parameterValues: {},
        externalPluginId: 'vst3-harness',
        externalInstanceId: 'loaded-vst3',
    };
    const bus = createTrack({ id: 'bus-1', name: 'Bus', kind: 'bus' });
    pluginScanStore.set({
        ...defaultPluginScanState,
        scannedPlugins: [
            {
                id: 'vst3-harness',
                name: 'VST3 Harness',
                vendor: 'Fixture',
                format: 'vst3',
                category: 'Instrument',
                path: '/plugins/harness.vst3',
                version: '1.0',
                descriptor_id: 'vst3-harness-desc',
                num_inputs: 0,
                num_outputs: 4,
                num_parameters: 0,
                has_custom_ui: false,
            },
        ],
    });
    const tracks = [{ ...source, devices: [device] }, bus];
    mocks.tracks = tracks;
    trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
    return { bus };
}

describe('IOSection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(executeAppAction).mockResolvedValue(undefined);
        mocks.tracks = [];
        trackStore.set(null);
        pluginScanStore.set(defaultPluginScanState);
        resetClapAuxReturnWitnesses();
        restoreClapAuxReturnFromProject(null);
        nativeClapAuxReturnStatusStore.set({});
        transportStore.set(defaultTransportState);
    });

    it.each([
        { portId: 12, name: 'Return A', channelCount: 1, label: '1 channel' },
        { portId: 19, name: 'Return B', channelCount: 2, label: '2 channels' },
    ])('selects $name from the Bus In control by keyboard', async ({ portId, name, label }) => {
        const { bus } = seedAuxReturnTracks();
        vi.mocked(listClapAuxOutputs).mockResolvedValue({
            outputs: [
                { portId: 12, name: 'Return A', layoutWitness: '57', channelCount: 1 },
                { portId: 19, name: 'Return B', layoutWitness: '57', channelCount: 2 },
            ],
            reason: null,
        });

        render(<IOSection track={bus} />);
        const input = screen.getByRole('button', { name: 'Bus input routing' });
        fireEvent.keyDown(input, { key: 'Enter' });
        const output = await screen.findByRole('menuitem', { name: `Keys / Harness / ${name} (${label})` });
        await act(async () => fireEvent.keyDown(output, { key: 'Enter' }));
        await vi.waitFor(() =>
            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'setClapAuxReturn',
                payload: {
                    route: {
                        busId: 'bus-1',
                        sourceTrackId: 'keys',
                        deviceId: 'instrument',
                        pluginId: 'clap-harness',
                        direction: 'output',
                        portId,
                    },
                    expectedRoute: null,
                },
            })
        );
        expect(
            readClapAuxReturnWitness({
                busId: 'bus-1',
                sourceTrackId: 'keys',
                deviceId: 'instrument',
                pluginId: 'clap-harness',
                direction: 'output',
                portId,
            })
        ).toEqual({ instanceId: 'loaded', layoutWitness: '57', name });
    });

    it('shows the current return invalidation on the Bus while playback keeps running', () => {
        const { bus } = seedAuxReturnTracks();
        const route = {
            busId: bus.id,
            sourceTrackId: 'keys',
            deviceId: 'instrument',
            pluginId: 'clap-harness',
            direction: 'output',
            portId: 12,
        } as const;
        restoreClapAuxReturnFromProject(route);
        rememberClapAuxReturnWitness(route, { instanceId: 'loaded', name: 'Return A', layoutWitness: '57' });
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        render(<IOSection track={bus} />);
        expect(screen.queryByRole('status')).toBeNull();

        act(() => {
            nativeClapAuxReturnStatusStore.set({
                [bus.id]: {
                    route,
                    active: false,
                    witness: readClapAuxReturnWitness(route),
                    reason: 'The CLAP instrument restarted. Select an available output while stopped.',
                },
            });
        });

        expect(screen.getByRole('button', { name: 'Bus input routing' })).toHaveTextContent('Return A');
        expect(screen.getByRole('status')).toHaveTextContent('Select an available output while stopped.');
        expect(transportStore.value?.isPlaying).toBe(true);
    });

    it('shows why an output from a replaced instance cannot be selected', async () => {
        const { bus, loadSource } = seedAuxReturnTracks();
        const live = {
            outputs: [{ portId: 12, name: 'Return A', layoutWitness: '57', channelCount: 1 as const }],
            reason: null,
        };
        const read = Promise.withResolvers<Awaited<ReturnType<typeof listClapAuxOutputs>>>();
        const reading = Promise.withResolvers<void>();
        vi.mocked(listClapAuxOutputs)
            .mockResolvedValueOnce(live)
            .mockImplementationOnce(() => {
                reading.resolve();
                return read.promise;
            });

        render(<IOSection track={bus} />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Bus input routing' }), { key: 'Enter' });
        const output = await screen.findByRole('menuitem', { name: 'Keys / Harness / Return A (1 channel)' });
        fireEvent.click(output);
        await reading.promise;
        loadSource('same-class-replacement');
        await act(async () => read.resolve(live));

        expect(await screen.findByRole('status')).toHaveTextContent('The selected CLAP output changed');
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it.each(['layout witness', 'project generation'])(
        'refuses a selection after the %s changes during recheck',
        async (changed) => {
            const { bus } = seedAuxReturnTracks();
            const port = { portId: 12, name: 'Return A', layoutWitness: '57', channelCount: 1 as const };
            const live = { outputs: [port], reason: null };
            const recheck = Promise.withResolvers<Awaited<ReturnType<typeof listClapAuxOutputs>>>();
            vi.mocked(listClapAuxOutputs).mockResolvedValueOnce(live).mockReturnValueOnce(recheck.promise);
            render(<IOSection track={bus} />);
            fireEvent.keyDown(screen.getByRole('button', { name: 'Bus input routing' }), { key: 'Enter' });
            fireEvent.click(await screen.findByRole('menuitem', { name: 'Keys / Harness / Return A (1 channel)' }));
            expect(listClapAuxOutputs).toHaveBeenNthCalledWith(2, 'loaded');
            if (changed === 'project generation') {
                act(() => resetClapAuxReturnWitnesses());
            }
            const result =
                changed === 'layout witness' ? { ...live, outputs: [{ ...port, layoutWitness: '58' }] } : live;
            await act(async () => recheck.resolve(result));
            expect(await screen.findByRole('status')).toHaveTextContent('The selected CLAP output changed');
            expect(executeUserAppAction).not.toHaveBeenCalled();
        }
    );

    it('disconnects only the selected receiving Bus through the reversible action', async () => {
        const { bus } = seedAuxReturnTracks();
        const route = {
            busId: bus.id,
            sourceTrackId: 'keys',
            deviceId: 'instrument',
            pluginId: 'clap-harness',
            direction: 'output',
            portId: 12,
        } as const;
        restoreClapAuxReturnFromProject(route);
        vi.mocked(listClapAuxOutputs).mockResolvedValue({ outputs: [], reason: null });

        const { unmount } = render(<IOSection track={makeBus({ id: 'other-bus', name: 'Other' })} />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Other input routing' }), { key: 'Enter' });
        const current = await screen.findByRole('menuitem', { name: 'Default' });
        expect(current).toHaveAttribute('aria-disabled', 'true');
        // The input the bus is on is a value, so it stays readable.
        expect(current).toHaveClass('text-text-secondary!');
        expect(screen.queryByRole('menuitem', { name: 'Disconnect CLAP return' })).toBeNull();
        expect(executeUserAppAction).not.toHaveBeenCalled();
        unmount();

        render(<IOSection track={bus} />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Bus input routing' }), { key: 'Enter' });
        const disconnect = await screen.findByRole('menuitem', { name: 'Disconnect CLAP return' });
        await act(async () => fireEvent.keyDown(disconnect, { key: 'Enter' }));

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setClapAuxReturn',
            payload: { route: null, expectedRoute: route },
        });
    });

    it('offers the admitted disconnect in ordinary playback and hides it for recording and punch', async () => {
        const { bus } = seedAuxReturnTracks();
        const route = {
            busId: bus.id,
            sourceTrackId: 'keys',
            deviceId: 'instrument',
            pluginId: 'clap-harness',
            direction: 'output',
            portId: 12,
        } as const;
        const witness = { instanceId: 'loaded', layoutWitness: '57', name: 'Return A' };
        restoreClapAuxReturnFromProject(route);
        rememberClapAuxReturnWitness(route, witness);
        nativeClapAuxReturnStatusStore.set({
            [bus.id]: {
                route,
                witness,
                active: true,
                reason: null,
                admission: {
                    engineIncarnation: '12345678-1234-4234-8234-123456789abc:1',
                    batchesApplied: 7,
                    connectedBatch: 6,
                },
            },
        });
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        render(<IOSection track={bus} />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Bus input routing' }), { key: 'Enter' });
        expect(await screen.findByRole('menuitem', { name: 'Disconnect CLAP return' })).toBeVisible();
        expect(listClapAuxOutputs).not.toHaveBeenCalled();
        act(() => recordingStartStore.set(true));
        expect(screen.queryByRole('menuitem', { name: 'Disconnect CLAP return' })).toBeNull();
        act(() => recordingStartStore.set(false));
        act(() => transportStore.set({ ...defaultTransportState, isPlaying: true, punchInEnabled: true }));
        expect(screen.queryByRole('menuitem', { name: 'Disconnect CLAP return' })).toBeNull();
    });

    it('shows the stopped-only reason without querying instruments when opening the menu during playback', () => {
        const { bus } = seedAuxReturnTracks();
        transportStore.set({ ...defaultTransportState, isPlaying: true });

        render(<IOSection track={bus} />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Bus input routing' }), { key: 'Enter' });

        const stoppedOnly = screen.getByRole('menuitem', { name: 'Stop playback to change the Bus input.' });
        expect(stoppedOnly).toHaveAttribute('aria-disabled', 'true');
        expect(stoppedOnly).toHaveClass('text-text-secondary!');
        expect(listClapAuxOutputs).not.toHaveBeenCalled();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('keeps the progress entry readable while the loaded outputs are read', () => {
        const { bus } = seedAuxReturnTracks();
        vi.mocked(listClapAuxOutputs).mockReturnValueOnce(new Promise<never>(() => undefined));

        render(<IOSection track={bus} />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Bus input routing' }), { key: 'Enter' });

        expect(screen.getByRole('menuitem', { name: 'Reading loaded outputs…' })).toHaveClass('text-text-secondary!');
    });

    it.each([
        { name: 'playback starts', reason: 'Stop playback to change the Bus input.' },
        { name: 'the receiving Bus is removed', reason: 'The receiving Bus is unavailable.' },
    ])('refuses a selection if $name during the live output recheck', async ({ name, reason }) => {
        const { bus } = seedAuxReturnTracks();
        const live = {
            outputs: [{ portId: 12, name: 'Return A', layoutWitness: '57', channelCount: 1 as const }],
            reason: null,
        };
        const recheck = Promise.withResolvers<Awaited<ReturnType<typeof listClapAuxOutputs>>>();
        vi.mocked(listClapAuxOutputs).mockResolvedValueOnce(live).mockReturnValueOnce(recheck.promise);

        render(<IOSection track={bus} />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Bus input routing' }), { key: 'Enter' });
        fireEvent.click(await screen.findByRole('menuitem', { name: 'Keys / Harness / Return A (1 channel)' }));
        expect(listClapAuxOutputs).toHaveBeenNthCalledWith(2, 'loaded');

        act(() => {
            if (name === 'playback starts') {
                transportStore.set({ ...defaultTransportState, isPlaying: true });
            } else {
                trackStore.update((state) => ({
                    tracks: state?.tracks.filter((track) => track.id !== bus.id) ?? [],
                    selectedTrackId: null,
                    ghostClips: [],
                }));
            }
        });
        await act(async () => recheck.resolve(live));

        expect(await screen.findByRole('status')).toHaveTextContent(reason);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it.each([
        { reason: null, label: 'No loaded CLAP auxiliary outputs', readable: 'No loaded CLAP auxiliary outputs' },
        {
            reason: 'The loaded plug-in changed.',
            label: 'Keys / Harness · The loaded plug-in changed.',
            readable: '· The loaded plug-in changed.',
        },
    ])('offers a disabled menu entry reading $label', async ({ reason, label, readable }) => {
        const { bus } = seedAuxReturnTracks();
        vi.mocked(listClapAuxOutputs).mockResolvedValue({ outputs: [], reason });

        render(<IOSection track={bus} />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Bus input routing' }), { key: 'Enter' });

        expect(await screen.findByRole('menuitem', { name: label })).toHaveAttribute('aria-disabled', 'true');
        expect(screen.getByText(readable)).toHaveClass('text-text-secondary!');
        expect(listClapAuxOutputs).toHaveBeenCalledExactlyOnceWith('loaded');
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('keeps the Bus input and displays the command refusal after selection', async () => {
        const { bus } = seedAuxReturnTracks();
        vi.mocked(listClapAuxOutputs).mockResolvedValue({
            outputs: [{ portId: 12, name: 'Return A', layoutWitness: '57', channelCount: 1 }],
            reason: null,
        });
        vi.mocked(executeUserAppAction).mockRejectedValueOnce(
            new Error('This auxiliary return would create a routing cycle.')
        );

        render(<IOSection track={bus} />);
        const input = screen.getByRole('button', { name: 'Bus input routing' });
        fireEvent.keyDown(input, { key: 'Enter' });
        fireEvent.click(await screen.findByRole('menuitem', { name: 'Keys / Harness / Return A (1 channel)' }));

        expect(await screen.findByRole('status')).toHaveTextContent(
            'This auxiliary return would create a routing cycle.'
        );
        expect(input).toHaveTextContent('Default');
        expect(executeUserAppAction).toHaveBeenCalledOnce();
    });

    it('shows "MIDI In" for a midi track and "Default" for an audio track', () => {
        const { rerender } = render(<IOSection track={{ ...baseTrack, kind: 'midi' }} />);
        expect(screen.getByText('MIDI In')).toBeInTheDocument();

        rerender(<IOSection track={{ ...baseTrack, kind: 'audio' }} />);
        expect(screen.getByText('Default')).toBeInTheDocument();
    });

    it('shows "Master" as the output label when routed to master', () => {
        render(<IOSection track={{ ...baseTrack, outputId: 'master' }} />);
        expect(screen.getByRole('button', { name: 'Master' })).toBeInTheDocument();
    });

    it('shows the bus name as the output label when routed to a bus', () => {
        mocks.tracks = [makeBus({ id: 'bus-7', name: 'Reverb Bus' })];
        render(<IOSection track={{ ...baseTrack, outputId: 'bus-7' }} />);
        expect(screen.getByRole('button', { name: 'Reverb Bus' })).toBeInTheDocument();
    });

    it('opens a menu of output targets outside the section, excluding the track itself, and marks the active one', () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' }), makeBus({ id: 'bus-2', name: 'Delay' })];
        const track: Track = { ...baseTrack, id: 'bus-1', kind: 'bus', outputId: 'bus-2' };

        const { container } = render(<IOSection track={track} />);

        const trigger = screen.getByRole('button', { name: 'Delay' });
        expect(trigger).toHaveAttribute('aria-expanded', 'false');

        fireEvent.keyDown(trigger, { key: 'Enter' });

        expect(trigger).toHaveAttribute('aria-expanded', 'true');
        expect(container).not.toContainElement(screen.getByRole('menu', { name: 'Output routing' }));
        // No browser menu opens over the list: the event's default is prevented.
        expect(fireEvent.contextMenu(screen.getByRole('menu', { name: 'Output routing' }))).toBe(false);

        // Master and Delay (bus-2) are valid targets; Reverb (the track itself, bus-1) is excluded.
        expect(screen.getByRole('menuitemradio', { name: 'Master' })).toHaveAttribute('aria-checked', 'false');
        expect(screen.getByRole('menuitemradio', { name: 'Delay' })).toHaveAttribute('aria-checked', 'true');
        expect(screen.queryByRole('menuitemradio', { name: 'Reverb' })).not.toBeInTheDocument();
    });

    it('dispatches one undoable setTrackOutput action for the chosen target, then closes the menu', () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        const track: Track = { ...baseTrack, id: 'track-9', outputId: 'master' };

        render(<IOSection track={track} />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Master' }), { key: 'Enter' });
        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Reverb' }));

        expect(executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setTrackOutput',
            payload: { trackId: 'track-9', outputId: 'bus-1', expectedOutputId: 'master' },
        });
        expect(screen.queryByRole('menu', { name: 'Output routing' })).not.toBeInTheDocument();
    });

    it('shows a human-readable hardware output label and preserves the raw output ID when routing', () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        const track: Track = { ...baseTrack, id: 'track-9', outputId: 'hw_out' };

        render(<IOSection track={track} />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Hardware output' }), { key: 'Enter' });
        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Master' }));

        expect(executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setTrackOutput',
            payload: { trackId: 'track-9', outputId: 'master', expectedOutputId: 'hw_out' },
        });
        expect(screen.queryByRole('menu', { name: 'Output routing' })).not.toBeInTheDocument();
    });

    it('does not offer a bus that already feeds this track, by output or by send', () => {
        mocks.tracks = [
            makeBus({ id: 'bus-1', name: 'Drum Bus' }),
            makeBus({ id: 'bus-2', name: 'Parallel Comp', outputId: 'bus-1' }),
            makeBus({ id: 'bus-3', name: 'Room', sends: [{ busId: 'bus-1', level: 0.5, preFader: false }] }),
            makeBus({ id: 'bus-4', name: 'Reverb' }),
        ];
        const track: Track = { ...baseTrack, id: 'bus-1', kind: 'bus', name: 'Drum Bus', outputId: 'master' };

        render(<IOSection track={track} />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Master' }), { key: 'Enter' });

        expect(screen.getAllByRole('menuitemradio').map((option) => option.textContent)).toEqual(['Master', 'Reverb']);
    });

    it('discovers and selects a VST3 auxiliary output via listVst3AuxOutputs', async () => {
        const { bus } = seedVst3AuxReturnTracks();
        vi.mocked(listVst3AuxOutputs).mockResolvedValue({
            outputs: [
                { portName: 'Mono Return', layoutWitness: '57', channelCount: 1 },
                { portName: 'Return B', layoutWitness: '57', channelCount: 2 },
            ],
            reason: null,
        });

        render(<IOSection track={bus} />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Bus input routing' }), { key: 'Enter' });
        const option = await screen.findByRole('menuitem', {
            name: 'Keys / VST3 Harness / Mono Return (1 channel)',
        });
        await act(async () => fireEvent.keyDown(option, { key: 'Enter' }));

        expect(listClapAuxOutputs).not.toHaveBeenCalled();
        await vi.waitFor(() =>
            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'setClapAuxReturn',
                payload: {
                    route: {
                        busId: 'bus-1',
                        sourceTrackId: 'keys',
                        deviceId: 'instrument',
                        pluginId: 'vst3-harness',
                        direction: 'output',
                        portName: 'Mono Return',
                    },
                    expectedRoute: null,
                },
            })
        );
        expect(
            readClapAuxReturnWitness({
                busId: 'bus-1',
                sourceTrackId: 'keys',
                deviceId: 'instrument',
                pluginId: 'vst3-harness',
                direction: 'output',
                portName: 'Mono Return',
            })
        ).toEqual({ instanceId: 'loaded-vst3', layoutWitness: '57', name: 'Mono Return' });
    });

    it('refuses a VST3 selection when the layout witness changes during recheck', async () => {
        const { bus } = seedVst3AuxReturnTracks();
        const port = { portName: 'Mono Return', layoutWitness: '57', channelCount: 1 as const };
        const live = { outputs: [port], reason: null };
        const recheck = Promise.withResolvers<Awaited<ReturnType<typeof listVst3AuxOutputs>>>();
        vi.mocked(listVst3AuxOutputs).mockResolvedValueOnce(live).mockReturnValueOnce(recheck.promise);

        render(<IOSection track={bus} />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Bus input routing' }), { key: 'Enter' });
        fireEvent.click(
            await screen.findByRole('menuitem', { name: 'Keys / VST3 Harness / Mono Return (1 channel)' })
        );
        expect(listVst3AuxOutputs).toHaveBeenNthCalledWith(2, 'loaded-vst3');

        await act(async () => recheck.resolve({ outputs: [{ ...port, layoutWitness: '58' }], reason: null }));

        expect(await screen.findByRole('status')).toHaveTextContent('The selected VST3 output changed');
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('disconnects a VST3 return while stopped and shows VST3-specific fallback label and status', async () => {
        const { bus } = seedVst3AuxReturnTracks();
        const route = {
            busId: bus.id,
            sourceTrackId: 'keys',
            deviceId: 'instrument',
            pluginId: 'vst3-harness',
            direction: 'output',
            portName: 'Mono Return',
        } as const;
        restoreClapAuxReturnFromProject(route);
        vi.mocked(listVst3AuxOutputs).mockResolvedValue({ outputs: [], reason: null });

        render(<IOSection track={bus} />);
        expect(screen.getByRole('button', { name: 'Bus input routing' })).toHaveTextContent('Mono Return');
        expect(screen.getByRole('status')).toHaveTextContent(
            'Select an output on the currently loaded VST3 instrument.'
        );

        fireEvent.keyDown(screen.getByRole('button', { name: 'Bus input routing' }), { key: 'Enter' });
        const disconnect = await screen.findByRole('menuitem', { name: 'Disconnect VST3 return' });
        await act(async () => fireEvent.keyDown(disconnect, { key: 'Enter' }));

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setClapAuxReturn',
            payload: { route: null, expectedRoute: route },
        });
    });

    it('offers Disconnect VST3 return during ordinary playback when admitted', async () => {
        const { bus } = seedVst3AuxReturnTracks();
        const route = {
            busId: bus.id,
            sourceTrackId: 'keys',
            deviceId: 'instrument',
            pluginId: 'vst3-harness',
            direction: 'output',
            portName: 'Mono Return',
        } as const;
        const witness = { instanceId: 'loaded-vst3', layoutWitness: '57', name: 'Mono Return' };
        restoreClapAuxReturnFromProject(route);
        rememberClapAuxReturnWitness(route, witness);
        nativeClapAuxReturnStatusStore.set({
            [bus.id]: {
                route,
                witness,
                active: true,
                reason: null,
                admission: {
                    engineIncarnation: '12345678-1234-4234-8234-123456789abc:1',
                    batchesApplied: 7,
                    connectedBatch: 6,
                },
            },
        });
        transportStore.set({ ...defaultTransportState, isPlaying: true });

        render(<IOSection track={bus} />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Bus input routing' }), { key: 'Enter' });

        expect(await screen.findByRole('menuitem', { name: 'Disconnect VST3 return' })).toBeVisible();
        expect(listVst3AuxOutputs).not.toHaveBeenCalled();
    });

    it.each([
        {
            description: 'uppercase scanned VST3 format',
            format: 'VST3',
            externalPluginPortableId: undefined,
        },
        {
            description: 'portable VST3 ID without a scanned row',
            format: undefined,
            externalPluginPortableId: 'vst3:com.example.synth',
        },
    ])(
        'queries listVst3AuxOutputs for a device identified by $description',
        async ({ format, externalPluginPortableId }) => {
            const source = createTrack({ id: 'keys', name: 'Keys', kind: 'midi', withoutDefaultDevice: true });
            const device = {
                id: 'instrument',
                name: 'VST3 Harness',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'vst3-harness',
                externalPluginPortableId,
                externalInstanceId: 'loaded-vst3',
            };
            const bus = createTrack({ id: 'bus-1', name: 'Bus', kind: 'bus' });
            pluginScanStore.set({
                ...defaultPluginScanState,
                scannedPlugins: format
                    ? [
                          {
                              id: 'vst3-harness',
                              name: 'VST3 Harness',
                              vendor: 'Fixture',
                              format,
                              category: 'Instrument',
                              path: '/plugins/harness.vst3',
                              version: '1.0',
                              descriptor_id: 'vst3-harness-desc',
                              num_inputs: 0,
                              num_outputs: 4,
                              num_parameters: 0,
                              has_custom_ui: false,
                          },
                      ]
                    : [],
            });
            const tracks = [{ ...source, devices: [device] }, bus];
            mocks.tracks = tracks;
            trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });

            vi.mocked(listVst3AuxOutputs).mockResolvedValue({
                outputs: [{ portName: 'Mono Return', layoutWitness: '57', channelCount: 1 }],
                reason: null,
            });

            render(<IOSection track={bus} />);
            fireEvent.keyDown(screen.getByRole('button', { name: 'Bus input routing' }), { key: 'Enter' });
            const option = await screen.findByRole('menuitem', {
                name: 'Keys / VST3 Harness / Mono Return (1 channel)',
            });
            await act(async () => fireEvent.keyDown(option, { key: 'Enter' }));

            expect(listClapAuxOutputs).not.toHaveBeenCalled();
            await vi.waitFor(() =>
                expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                    type: 'setClapAuxReturn',
                    payload: {
                        route: {
                            busId: 'bus-1',
                            sourceTrackId: 'keys',
                            deviceId: 'instrument',
                            pluginId: 'vst3-harness',
                            direction: 'output',
                            portName: 'Mono Return',
                        },
                        expectedRoute: null,
                    },
                })
            );
        }
    );
});
