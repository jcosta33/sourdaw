import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type Track, type TrackStoreState } from '#/modules/Arrangement/stores';
import { type SidechainStoreState } from '#/modules/Routing/stores';

import { SidechainKeySection } from '../SidechainKeySection';

type SidechainRoute = SidechainStoreState['routes'][number];

const mocks = vi.hoisted(() => {
    let lastTracks: Track[] = [];
    let tracksSnapshot: TrackStoreState = { tracks: lastTracks, selectedTrackId: null, ghostClips: [] };
    let lastRoutes: SidechainRoute[] = [];
    let routesSnapshot = { routes: lastRoutes };

    return {
        tracks: lastTracks,
        routes: lastRoutes,
        projectIdentity: 'project-1',
        getTracksSnapshot() {
            if (this.tracks !== lastTracks) {
                lastTracks = this.tracks;
                tracksSnapshot = { tracks: lastTracks, selectedTrackId: null, ghostClips: [] };
            }
            return tracksSnapshot;
        },
        getRoutesSnapshot() {
            if (this.routes !== lastRoutes) {
                lastRoutes = this.routes;
                routesSnapshot = { routes: lastRoutes };
            }
            return routesSnapshot;
        },
        executeUserAppAction: vi.fn<(action: unknown, options?: { shouldExecute?: () => boolean }) => Promise<void>>(
            async () => undefined
        ),
        executeUserAppActionBatch: vi.fn<
            (
                actions: readonly unknown[],
                options?: { shouldExecute?: () => boolean; groupLabel?: string }
            ) => Promise<void>
        >(async () => undefined),
    };
});

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        ...actual,
        trackStore: {
            get value() {
                return mocks.getTracksSnapshot();
            },
            getSnapshot: () => mocks.getTracksSnapshot(),
            subscribeReact: () => () => undefined,
        },
    };
});

vi.mock('#/modules/Routing/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Routing/stores')>();
    return {
        ...actual,
        sidechainStore: {
            get value() {
                return mocks.getRoutesSnapshot();
            },
            getSnapshot: () => mocks.getRoutesSnapshot(),
            subscribeReact: () => () => undefined,
        },
    };
});

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: mocks.executeUserAppAction,
    executeUserAppActionBatch: mocks.executeUserAppActionBatch,
}));

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    captureProjectIdentity: () => mocks.projectIdentity,
}));

function makeTrack(id: string, name: string, overrides: Partial<Track> = {}): Track {
    return {
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#00ff88',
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
        ...overrides,
    };
}

function makeLockedClip(id: string, trackId = 'bass'): Track['clips'][number] {
    return {
        id,
        trackId,
        name: 'Locked clip',
        type: 'audio',
        startBeat: 0,
        endBeat: 4,
        audioOffsetBeats: 0,
        gain: 1,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        muted: false,
        locked: true,
        color: '#00ff88',
        audioBufferId: 'buf-1',
    };
}

function makeRoute(id: string, sourceTrackId: string, overrides: Partial<SidechainRoute> = {}): SidechainRoute {
    return {
        id,
        sourceTrackId,
        targetTrackId: 'bass',
        targetDeviceId: 'sc-1',
        targetParameterId: 'threshold',
        gain: 0.75,
        tap: 'pre-fader',
        ...overrides,
    };
}

function removePayload(route: SidechainRoute) {
    return {
        type: 'removeSidechainRoute',
        payload: {
            sourceTrackId: route.sourceTrackId,
            targetTrackId: route.targetTrackId,
            routeId: route.id,
            targetDeviceId: route.targetDeviceId,
            targetParameterId: route.targetParameterId,
            gain: route.gain,
            tap: route.tap,
        },
    };
}

describe('SidechainKeySection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.projectIdentity = 'project-1';
        mocks.routes = [];
        mocks.tracks = [
            makeTrack('bass', 'Bass', {
                devices: [
                    {
                        id: 'sc-1',
                        name: 'Sidechain Compressor',
                        type: 'builtin-sidechain-compressor',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            }),
            makeTrack('drums', 'Drums'),
            makeTrack('synth', 'Synth', { kind: 'midi' }),
            makeTrack('bus-1', 'Drum Bus', { kind: 'bus' }),
            makeTrack('vca-1', 'VCA 1', { kind: 'vca', outputId: '' }),
            makeTrack('folder-1', 'Folder', { kind: 'folder', outputId: '' }),
            makeTrack('master', 'Master', { kind: 'master', outputId: '' }),
        ];
    });

    it('filters candidates to audio, midi, and bus tracks excluding self, vca, master, and folder', () => {
        render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);

        const select = screen.getByLabelText('Key Input');
        const status = screen.getByRole('status');
        expect(status).toHaveAttribute('data-testid', 'sidechain-key-status');
        expect(select).toHaveAttribute('aria-describedby', status.getAttribute('id'));
        const options = Array.from(select.querySelectorAll('option')).map((option) => ({
            value: option.getAttribute('value'),
            text: option.textContent,
            disabled: option.disabled,
        }));

        expect(options).toEqual([
            { value: '', text: 'None', disabled: false },
            { value: 'drums', text: 'Drums', disabled: false },
            { value: 'synth', text: 'Synth', disabled: false },
            { value: 'bus-1', text: 'Drum Bus', disabled: false },
        ]);
        expect(status).toHaveTextContent('No key connected. Choose a track to trigger gain reduction.');
    });

    it('annotates disabled candidate tracks without disabling selection', () => {
        mocks.tracks = [
            makeTrack('bass', 'Bass'),
            makeTrack('muted-key', 'Disabled Key', { disabled: true }),
            makeTrack('ok-key', 'Clean Key'),
        ];

        render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);

        const options = Array.from(screen.getByTestId('sidechain-key-select').querySelectorAll('option')).map(
            (option) => ({
                value: option.value,
                text: option.textContent,
                disabled: option.disabled,
            })
        );

        expect(options).toEqual([
            { value: '', text: 'None', disabled: false },
            { value: 'muted-key', text: 'Disabled Key (disabled)', disabled: false },
            { value: 'ok-key', text: 'Clean Key', disabled: false },
        ]);
    });

    it('disables the select and explains when no eligible candidate tracks exist and no route is connected', () => {
        mocks.tracks = [
            makeTrack('bass', 'Bass'),
            makeTrack('vca-1', 'VCA 1', { kind: 'vca', outputId: '' }),
            makeTrack('master', 'Master', { kind: 'master', outputId: '' }),
        ];

        render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);

        expect(screen.getByTestId('sidechain-key-select')).toBeDisabled();
        expect(screen.getByTestId('sidechain-key-status')).toHaveTextContent(
            'Add another audio, MIDI, or bus track to use as a key input.'
        );
    });

    it('disables adding when target track is frozen, but keeps select enabled to disconnect an existing route', () => {
        mocks.tracks[0] = makeTrack('bass', 'Bass', { frozen: true });

        const { rerender } = render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);
        expect(screen.getByTestId('sidechain-key-select')).toBeDisabled();
        expect(screen.getByRole('status')).toHaveTextContent(
            'Target track is frozen — unfreeze the track to assign a key source.'
        );

        mocks.routes = [makeRoute('r-1', 'drums')];
        rerender(<SidechainKeySection trackId="bass" deviceId="sc-1" />);

        const select = screen.getByTestId('sidechain-key-select');
        const status = screen.getByRole('status');
        expect(select).not.toBeDisabled();
        expect(select).toHaveValue('drums');
        expect(select).toHaveAttribute('aria-describedby', status.getAttribute('id'));

        const options = Array.from(select.querySelectorAll('option'));
        const drumsOption = options.find((option) => option.value === 'drums');
        const synthOption = options.find((option) => option.value === 'synth');
        expect(drumsOption?.disabled).toBe(false);
        expect(synthOption?.disabled).toBe(true);
        expect(synthOption?.textContent).toBe('Synth (Target track is frozen)');
        expect(status).toHaveTextContent('Connected: Drums (pre-fader)');
        expect(status).toHaveTextContent('Target track is frozen');
    });

    it('disables source options that are frozen, have locked clips, or would create a routing cycle', () => {
        mocks.tracks = [
            makeTrack('bass', 'Bass', { outputId: 'loop-bus' }),
            makeTrack('loop-bus', 'Loop Bus', { kind: 'bus' }),
            makeTrack('frozen-src', 'Frozen Key', { frozen: true }),
            makeTrack('locked-src', 'Locked Key', { clips: [makeLockedClip('clip-1', 'locked-src')] }),
            makeTrack('ok-src', 'Clean Key'),
        ];

        render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);

        const options = Array.from(screen.getByTestId('sidechain-key-select').querySelectorAll('option')).map(
            (option) => ({
                value: option.value,
                text: option.textContent,
                disabled: option.disabled,
            })
        );

        expect(options).toEqual([
            { value: '', text: 'None', disabled: false },
            { value: 'loop-bus', text: 'Loop Bus (Would create a routing loop)', disabled: true },
            { value: 'frozen-src', text: 'Frozen Key (Frozen track)', disabled: true },
            { value: 'locked-src', text: 'Locked Key (Has locked clips)', disabled: true },
            { value: 'ok-src', text: 'Clean Key', disabled: false },
        ]);
    });

    it('keeps the sole source enabled even in a legacy cycle while disabling cycling alternatives', () => {
        mocks.tracks = [
            makeTrack('bass', 'Bass', { outputId: 'loop-bus' }),
            makeTrack('loop-bus', 'Loop Bus', { kind: 'bus', outputId: 'synth' }),
            makeTrack('synth', 'Synth', { kind: 'midi' }),
            makeTrack('drums', 'Drums'),
        ];
        // Legacy project where loop-bus already keys bass even though bass feeds loop-bus -> synth.
        mocks.routes = [makeRoute('r-1', 'loop-bus')];

        render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);

        const options = Array.from(screen.getByTestId('sidechain-key-select').querySelectorAll('option'));
        const loopBusOption = options.find((option) => option.value === 'loop-bus');
        const synthOption = options.find((option) => option.value === 'synth');
        const drumsOption = options.find((option) => option.value === 'drums');
        expect(loopBusOption?.disabled).toBe(false);
        expect(synthOption?.disabled).toBe(true);
        expect(synthOption?.textContent).toBe('Synth (Would create a routing loop)');
        expect(drumsOption?.disabled).toBe(false);
        expect(screen.getByTestId('sidechain-key-select')).toHaveValue('loop-bus');
    });

    it('shows disabled reason when target track has locked clips and blocks new assignments', () => {
        mocks.tracks[0] = makeTrack('bass', 'Bass', { clips: [makeLockedClip('lock-1')] });

        render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);

        expect(screen.getByTestId('sidechain-key-select')).toBeDisabled();
        expect(screen.getByRole('status')).toHaveTextContent(
            'Target track has locked clips — unlock its clips to assign a key source.'
        );
    });

    it('keeps a missing sole route source selectable so the combobox reflects durable state', () => {
        mocks.routes = [makeRoute('r-orphan', 'deleted-track')];

        render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);

        const select = screen.getByTestId('sidechain-key-select');
        expect(select).toHaveValue('deleted-track');
        expect(screen.getByRole('option', { name: 'Missing track' })).toHaveAttribute('value', 'deleted-track');
        expect(screen.getByTestId('sidechain-key-status')).toHaveTextContent('Connected: Missing track (pre-fader)');
    });

    it('dispatches exact add, remove, switch, and no-op actions with project identity guard', () => {
        const { rerender } = render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);

        // Add
        fireEvent.change(screen.getByTestId('sidechain-key-select'), { target: { value: 'drums' } });
        expect(mocks.executeUserAppAction).toHaveBeenCalledTimes(1);
        const [addAction, addOptions] = mocks.executeUserAppAction.mock.calls[0]!;
        expect(addAction).toEqual({
            type: 'addSidechainRoute',
            payload: { sourceTrackId: 'drums', targetTrackId: 'bass', targetDeviceId: 'sc-1' },
        });
        expect(addOptions?.shouldExecute?.()).toBe(true);
        mocks.projectIdentity = 'project-2';
        expect(addOptions?.shouldExecute?.()).toBe(false);
        mocks.projectIdentity = 'project-1';

        // Re-select same sole source -> no-op
        mocks.executeUserAppAction.mockClear();
        const existingRoute = makeRoute('r-1', 'drums');
        mocks.routes = [existingRoute];
        rerender(<SidechainKeySection trackId="bass" deviceId="sc-1" />);
        fireEvent.change(screen.getByTestId('sidechain-key-select'), { target: { value: 'drums' } });
        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(mocks.executeUserAppActionBatch).not.toHaveBeenCalled();

        // Switch sole source A -> B atomically
        fireEvent.change(screen.getByTestId('sidechain-key-select'), { target: { value: 'synth' } });
        expect(mocks.executeUserAppActionBatch).toHaveBeenCalledTimes(1);
        const [switchActions, switchOptions] = mocks.executeUserAppActionBatch.mock.calls[0]!;
        expect(switchActions).toEqual([
            removePayload(existingRoute),
            {
                type: 'addSidechainRoute',
                payload: { sourceTrackId: 'synth', targetTrackId: 'bass', targetDeviceId: 'sc-1' },
            },
        ]);
        expect(switchOptions?.groupLabel).toBe('Change sidechain key input');
        expect(switchOptions?.shouldExecute?.()).toBe(true);
        mocks.projectIdentity = 'project-2';
        expect(switchOptions?.shouldExecute?.()).toBe(false);
        mocks.projectIdentity = 'project-1';

        // Clear sole source
        mocks.executeUserAppAction.mockClear();
        fireEvent.change(screen.getByTestId('sidechain-key-select'), { target: { value: '' } });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith(
            removePayload(existingRoute),
            expect.objectContaining({ shouldExecute: expect.any(Function) })
        );
    });

    it('supports collapsing, clearing, and disconnecting individual routes when multiple routes target the device', () => {
        const routeA = makeRoute('r-a', 'drums', { gain: 0.6 });
        const routeB = makeRoute('r-b', 'synth', { gain: 0.9 });
        mocks.routes = [routeA, routeB];

        render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);

        const select = screen.getByTestId('sidechain-key-select');
        const status = screen.getByRole('status');
        expect(select).toHaveValue('');
        expect(select).toHaveAttribute('aria-describedby', status.getAttribute('id'));
        expect(screen.getByRole('option', { name: 'Multiple sources (select one to replace)' })).toBeInTheDocument();
        expect(status).toHaveTextContent('Connected: Drums, Synth (pre-fader)');

        // Disconnect single route
        fireEvent.click(screen.getByRole('button', { name: 'Disconnect Synth sidechain key' }));
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith(
            removePayload(routeB),
            expect.objectContaining({ shouldExecute: expect.any(Function) })
        );

        // Collapse to one of the existing routes preserves it and removes only the other
        mocks.executeUserAppAction.mockClear();
        fireEvent.change(select, { target: { value: 'drums' } });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith(
            removePayload(routeB),
            expect.objectContaining({ shouldExecute: expect.any(Function) })
        );
        expect(mocks.executeUserAppActionBatch).not.toHaveBeenCalled();

        // Replace with a third route removes both and adds new
        mocks.executeUserAppAction.mockClear();
        fireEvent.change(select, { target: { value: 'bus-1' } });
        expect(mocks.executeUserAppActionBatch).toHaveBeenCalledWith(
            [
                removePayload(routeA),
                removePayload(routeB),
                {
                    type: 'addSidechainRoute',
                    payload: { sourceTrackId: 'bus-1', targetTrackId: 'bass', targetDeviceId: 'sc-1' },
                },
            ],
            expect.objectContaining({
                groupLabel: 'Change sidechain key input',
                shouldExecute: expect.any(Function),
            })
        );

        // Clear all via the real Clear all button (not synthetic empty select change)
        mocks.executeUserAppActionBatch.mockClear();
        const clearAllButton = screen.getByRole('button', { name: 'Clear all' });
        expect(status).not.toHaveTextContent('Clear all');
        expect(status).not.toContainElement(clearAllButton);
        fireEvent.click(clearAllButton);
        expect(mocks.executeUserAppActionBatch).toHaveBeenCalledTimes(1);
        const [clearActions, clearOptions] = mocks.executeUserAppActionBatch.mock.calls[0]!;
        expect(clearActions).toEqual([removePayload(routeA), removePayload(routeB)]);
        expect(clearOptions?.groupLabel).toBe('Clear sidechain key inputs');
        expect(clearOptions?.shouldExecute?.()).toBe(true);
        mocks.projectIdentity = 'project-2';
        expect(clearOptions?.shouldExecute?.()).toBe(false);
        mocks.projectIdentity = 'project-1';
    });

    it('collapses duplicate same-source routes and disambiguates duplicate Disconnect labels', () => {
        const route1 = makeRoute('r-1', 'drums', { gain: 0.6 });
        const route2 = makeRoute('r-2', 'drums', { gain: 0.8 });
        mocks.routes = [route1, route2];

        render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);

        expect(screen.getByRole('button', { name: 'Disconnect Drums sidechain key (1)' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Disconnect Drums sidechain key (2)' })).toBeInTheDocument();

        fireEvent.change(screen.getByTestId('sidechain-key-select'), { target: { value: 'drums' } });
        expect(mocks.executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith(
            removePayload(route2),
            expect.objectContaining({ shouldExecute: expect.any(Function) })
        );
        expect(mocks.executeUserAppActionBatch).not.toHaveBeenCalled();
    });

    it('batches removals when collapsing three active routes to one existing source', () => {
        const routeA = makeRoute('r-a', 'drums');
        const routeB = makeRoute('r-b', 'synth');
        const routeC = makeRoute('r-c', 'bus-1');
        mocks.routes = [routeA, routeB, routeC];

        render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);

        fireEvent.change(screen.getByTestId('sidechain-key-select'), { target: { value: 'drums' } });
        expect(mocks.executeUserAppActionBatch).toHaveBeenCalledTimes(1);
        const [actions, options] = mocks.executeUserAppActionBatch.mock.calls[0]!;
        expect(actions).toEqual([removePayload(routeB), removePayload(routeC)]);
        expect(options?.groupLabel).toBe('Change sidechain key input');
        expect(options?.shouldExecute?.()).toBe(true);
        mocks.projectIdentity = 'project-2';
        expect(options?.shouldExecute?.()).toBe(false);
    });

    it('notes target blocked state in the multi-route status message while keeping Clear all and Disconnect enabled', () => {
        mocks.tracks[0] = makeTrack('bass', 'Bass', { frozen: true });
        mocks.routes = [makeRoute('r-a', 'drums'), makeRoute('r-b', 'synth')];

        render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);

        expect(screen.getByRole('status')).toHaveTextContent(
            'Connected: Drums, Synth (pre-fader) — Target track is frozen. Disconnect or Clear all to remove routes.'
        );
        expect(screen.getByRole('button', { name: 'Clear all' })).not.toBeDisabled();
        expect(screen.getByRole('button', { name: 'Disconnect Drums sidechain key' })).not.toBeDisabled();
    });

    it('renders Tap Point selector for sole route and dispatches atomic tap switch', () => {
        const route = makeRoute('r-1', 'drums', { tap: 'pre-fader' });
        mocks.routes = [route];

        render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);

        const tapSelect = screen.getByTestId('sidechain-tap-select');
        expect(screen.getByLabelText('Tap Point')).toBe(tapSelect);
        expect(tapSelect).toHaveValue('pre-fader');
        expect(tapSelect).not.toBeDisabled();

        // No-op when selecting current tap
        fireEvent.change(tapSelect, { target: { value: 'pre-fader' } });
        expect(mocks.executeUserAppActionBatch).not.toHaveBeenCalled();

        // Switch pre-fader -> post-fader
        fireEvent.change(tapSelect, { target: { value: 'post-fader' } });
        expect(mocks.executeUserAppActionBatch).toHaveBeenCalledTimes(1);
        const [actions, options] = mocks.executeUserAppActionBatch.mock.calls[0]!;
        expect(actions).toEqual([
            removePayload(route),
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: route.sourceTrackId,
                    targetTrackId: route.targetTrackId,
                    routeId: route.id,
                    targetDeviceId: route.targetDeviceId,
                    targetParameterId: route.targetParameterId,
                    gain: route.gain,
                    tap: 'post-fader',
                },
            },
        ]);
        expect(options?.groupLabel).toBe('Change sidechain tap point');
        expect(options?.shouldExecute?.()).toBe(true);
        mocks.projectIdentity = 'project-2';
        expect(options?.shouldExecute?.()).toBe(false);
    });

    it('disables tap point selector when target or source track is frozen or has locked clips', () => {
        mocks.routes = [makeRoute('r-1', 'drums')];
        mocks.tracks[1] = makeTrack('drums', 'Drums', { frozen: true });

        const { rerender } = render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);
        expect(screen.getByTestId('sidechain-tap-select')).toBeDisabled();

        mocks.tracks[1] = makeTrack('drums', 'Drums', { clips: [makeLockedClip('lock-src', 'drums')] });
        rerender(<SidechainKeySection trackId="bass" deviceId="sc-1" />);
        expect(screen.getByTestId('sidechain-tap-select')).toBeDisabled();

        mocks.tracks[1] = makeTrack('drums', 'Drums');
        mocks.tracks[0] = makeTrack('bass', 'Bass', { frozen: true });
        rerender(<SidechainKeySection trackId="bass" deviceId="sc-1" />);
        expect(screen.getByTestId('sidechain-tap-select')).toBeDisabled();
    });

    it('renders per-route tap point selectors in multi-route mode', () => {
        const routeA = makeRoute('r-a', 'drums', { tap: 'pre-fader' });
        const routeB = makeRoute('r-b', 'synth', { tap: 'post-fader' });
        mocks.routes = [routeA, routeB];

        render(<SidechainKeySection trackId="bass" deviceId="sc-1" />);

        expect(screen.getByRole('status')).toHaveTextContent(
            'Connected: Drums (pre-fader), Synth (post-fader)'
        );
        const selectA = screen.getByTestId('sidechain-tap-select-r-a');
        const selectB = screen.getByTestId('sidechain-tap-select-r-b');
        expect(selectA).toHaveValue('pre-fader');
        expect(selectB).toHaveValue('post-fader');

        fireEvent.change(selectB, { target: { value: 'pre-fader' } });
        expect(mocks.executeUserAppActionBatch).toHaveBeenCalledTimes(1);
        const [actions, options] = mocks.executeUserAppActionBatch.mock.calls[0]!;
        expect(actions).toEqual([
            removePayload(routeB),
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: routeB.sourceTrackId,
                    targetTrackId: routeB.targetTrackId,
                    routeId: routeB.id,
                    targetDeviceId: routeB.targetDeviceId,
                    targetParameterId: routeB.targetParameterId,
                    gain: routeB.gain,
                    tap: 'pre-fader',
                },
            },
        ]);
        expect(options?.groupLabel).toBe('Change sidechain tap point');
    });
});
