import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { nativeClapAuxReturnStatusStore } from '#/modules/AudioEngine/stores';
import { executeAppAction, executeUserAppAction } from '#/modules/Command/useCases';
import { listClapAuxOutputs } from '#/modules/PluginHost/useCases';
import {
    rememberClapAuxReturnWitness,
    resetClapAuxReturnWitnesses,
    restoreClapAuxReturnFromProject,
} from '#/modules/Routing/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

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

describe('IOSection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(executeAppAction).mockResolvedValue(undefined);
        mocks.tracks = [];
        trackStore.set(null);
        resetClapAuxReturnWitnesses();
        restoreClapAuxReturnFromProject(null);
        nativeClapAuxReturnStatusStore.set({ route: null, active: false, reason: null });
        transportStore.set(defaultTransportState);
    });

    it('selects a named auxiliary output from the Bus In control by keyboard', async () => {
        const { bus } = seedAuxReturnTracks();
        vi.mocked(listClapAuxOutputs).mockResolvedValue({
            outputs: [{ portId: 12, name: 'Return A', layoutWitness: '57' }],
            reason: null,
        });

        render(<IOSection track={bus} />);
        const input = screen.getByRole('button', { name: 'Bus input routing' });
        fireEvent.keyDown(input, { key: 'Enter' });
        const output = await screen.findByRole('menuitem', { name: 'Keys / Harness / Return A' });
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
                        portId: 12,
                    },
                    expectedRoute: null,
                },
            })
        );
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
                route,
                active: false,
                layoutWitness: '57',
                reason: 'The CLAP instrument restarted. Select an available output while stopped.',
            });
        });

        expect(screen.getByRole('button', { name: 'Bus input routing' })).toHaveTextContent('Return A');
        expect(screen.getByRole('status')).toHaveTextContent('Select an available output while stopped.');
        expect(transportStore.value?.isPlaying).toBe(true);
    });

    it('shows why an output from a replaced instance cannot be selected', async () => {
        const { bus, loadSource } = seedAuxReturnTracks();
        const live = { outputs: [{ portId: 12, name: 'Return A', layoutWitness: '57' }], reason: null };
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
        const output = await screen.findByRole('menuitem', { name: 'Keys / Harness / Return A' });
        fireEvent.click(output);
        await reading.promise;
        loadSource('same-class-replacement');
        await act(async () => read.resolve(live));

        expect(await screen.findByRole('status')).toHaveTextContent('The selected CLAP output changed');
        expect(executeUserAppAction).not.toHaveBeenCalled();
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

    it('opens a listbox of output targets on click, excluding the track itself, and marks the active one', () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' }), makeBus({ id: 'bus-2', name: 'Delay' })];
        const track: Track = { ...baseTrack, id: 'bus-1', kind: 'bus', outputId: 'bus-2' };

        render(<IOSection track={track} />);

        const trigger = screen.getByRole('button', { name: 'Delay' });
        expect(trigger).toHaveAttribute('aria-expanded', 'false');

        fireEvent.click(trigger);

        expect(trigger).toHaveAttribute('aria-expanded', 'true');
        const listbox = screen.getByRole('listbox', { name: 'Output routing' });
        expect(listbox).toBeInTheDocument();

        // Master and Delay (bus-2) are valid targets; Reverb (the track itself, bus-1) is excluded.
        expect(screen.getByRole('option', { name: 'Master' })).toBeInTheDocument();
        const activeOption = screen.getByRole('option', { name: 'Delay' });
        expect(activeOption).toHaveAttribute('aria-selected', 'true');
        expect(screen.queryByRole('option', { name: 'Reverb' })).not.toBeInTheDocument();
    });

    it('dispatches one undoable setTrackOutput action for the chosen target, then closes the listbox', () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        const track: Track = { ...baseTrack, id: 'track-9', outputId: 'master' };

        render(<IOSection track={track} />);
        fireEvent.click(screen.getByRole('button', { name: 'Master' }));
        fireEvent.click(screen.getByRole('option', { name: 'Reverb' }));

        expect(executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setTrackOutput',
            payload: { trackId: 'track-9', outputId: 'bus-1', expectedOutputId: 'master' },
        });
        expect(screen.queryByRole('listbox', { name: 'Output routing' })).not.toBeInTheDocument();
    });

    it('shows a human-readable hardware output label and preserves the raw output ID when routing', () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        const track: Track = { ...baseTrack, id: 'track-9', outputId: 'hw_out' };

        render(<IOSection track={track} />);
        fireEvent.click(screen.getByRole('button', { name: 'Hardware output' }));
        fireEvent.click(screen.getByRole('option', { name: 'Master' }));

        expect(executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setTrackOutput',
            payload: { trackId: 'track-9', outputId: 'master', expectedOutputId: 'hw_out' },
        });
        expect(screen.queryByRole('listbox', { name: 'Output routing' })).not.toBeInTheDocument();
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
        fireEvent.click(screen.getByRole('button', { name: 'Master' }));

        expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Master', 'Reverb']);
    });
});
