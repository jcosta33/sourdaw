import { screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { renderWithOpenRows as render } from '../../../../__tests__/foldRows';
import { TrackMidiOutputSection } from '../TrackMidiOutputSection';

import type { Track } from '../../../../models/TrackViewTypes';

const mockExecuteUserAppAction = vi.fn(async (..._args: unknown[]) => undefined);
const mockToggleChordTrackFollow = vi.fn();

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        executeUserAppAction: (...args: unknown[]) => mockExecuteUserAppAction(...args),
    };
});

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        toggleChordTrackFollow: (...args: unknown[]) => mockToggleChordTrackFollow(...args),
    };
});

vi.mock('#/components/daw/DawCompactCheckbox', () => ({
    DawCompactCheckbox: ({
        checked,
        onChange,
        ...props
    }: React.InputHTMLAttributes<HTMLInputElement> & { checked: boolean; onChange: () => void }) => (
        <input type="checkbox" checked={checked} onChange={onChange} {...props} />
    ),
}));

vi.mock('#/components/daw/DawCompactSelect', () => ({
    DawCompactSelect: ({
        value,
        onChange,
        children,
        ...props
    }: React.SelectHTMLAttributes<HTMLSelectElement> & {
        value: string;
        onChange: (e: React.ChangeEvent<HTMLSelectElement>) => void;
        children: React.ReactNode;
    }) => (
        <select value={value} onChange={onChange} {...props}>
            {children}
        </select>
    ),
}));

vi.mock('#/components/daw/DawHeaderBand', () => ({
    DawHeaderBand: ({ title }: { title?: string }) => <div data-testid="header-band">{title}</div>,
}));

vi.mock('../../../components/Inspector/SurfaceCard', () => ({
    SurfaceCard: ({ children }: { children: React.ReactNode }) => <div data-testid="surface-card">{children}</div>,
}));

describe('TrackMidiOutputSection', () => {
    const mockTrack: Track = {
        id: 'track-1',
        name: 'Test Track',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices: [],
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

    const mockAllTracks: Track[] = [mockTrack, { ...mockTrack, id: 'track-2', name: 'Destination Track' }];

    beforeEach(() => {
        vi.clearAllMocks();
    });

    const getDestinationSelect = () =>
        screen.getByRole<HTMLSelectElement>('combobox', { name: 'MIDI output destination' });
    const getFollowChordCheckbox = () => screen.getByRole('checkbox', { name: 'Follow chord track' });

    it('should render without crashing', () => {
        render(<TrackMidiOutputSection track={mockTrack} allTracks={mockAllTracks} />);
        expect(screen.getByTestId('header-band')).toHaveTextContent('MIDI Output');
    });

    it('should render output destination select', () => {
        render(<TrackMidiOutputSection track={mockTrack} allTracks={mockAllTracks} />);
        expect(getDestinationSelect()).toBeInTheDocument();
    });

    it('should show "No MIDI routing" option', () => {
        render(<TrackMidiOutputSection track={mockTrack} allTracks={mockAllTracks} />);
        expect(screen.getByText('No MIDI routing')).toBeInTheDocument();
    });

    it('should show other MIDI tracks in select', () => {
        render(<TrackMidiOutputSection track={mockTrack} allTracks={mockAllTracks} />);
        expect(screen.getByText('Destination Track')).toBeInTheDocument();
    });

    it('should not show current track in select options', () => {
        render(<TrackMidiOutputSection track={mockTrack} allTracks={mockAllTracks} />);
        const options = screen.getAllByRole('option');
        const optionTexts = options.map((opt) => opt.textContent);
        expect(optionTexts).not.toContain('Test Track');
    });

    it('excludes non-MIDI, disabled, frozen states, and cycle-forming MIDI destinations', () => {
        const audioTrack: Track = { ...mockTrack, id: 'audio-1', name: 'Audio Track', kind: 'audio' };
        const busTrack: Track = { ...mockTrack, id: 'bus-1', name: 'Bus Track', kind: 'bus' };
        const disabledTrack: Track = { ...mockTrack, id: 'disabled-1', name: 'Disabled Track', disabled: true };
        const frozenTrack: Track = {
            ...mockTrack,
            id: 'frozen-1',
            name: 'Frozen Track',
            frozen: true,
            freezeState: { status: 'frozen', frozenBufferId: 'buf-1' },
        };
        const staleFrozenTrack: Track = {
            ...mockTrack,
            id: 'stale-frozen-1',
            name: 'Stale Frozen Track',
            frozen: true,
            freezeState: { status: 'stale', frozenBufferId: 'buf-stale' },
        };
        const errorFrozenTrack: Track = {
            ...mockTrack,
            id: 'error-frozen-1',
            name: 'Error Frozen Track',
            frozen: true,
            freezeState: { status: 'error', frozenBufferId: 'buf-error', errorMessage: 'Freeze failed' },
        };
        const freezingTrack: Track = {
            ...mockTrack,
            id: 'freezing-1',
            name: 'Freezing Track',
            freezeState: { status: 'freezing', renderProgress: 0.5 },
        };
        const staleUnfrozenFlagTrack: Track = {
            ...mockTrack,
            id: 'stale-unfrozen-flag-1',
            name: 'Stale Unfrozen Flag Track',
            frozen: false,
            freezeState: { status: 'stale', frozenBufferId: 'buf-stale' },
        };
        const errorUnfrozenFlagTrack: Track = {
            ...mockTrack,
            id: 'error-unfrozen-flag-1',
            name: 'Error Unfrozen Flag Track',
            frozen: false,
            freezeState: { status: 'error', errorMessage: 'Freeze failed' },
        };
        const directCycleTrack: Track = {
            ...mockTrack,
            id: 'cycle-direct',
            name: 'Direct Cycle Track',
            midiOutputTrackId: 'track-1',
        };
        const indirectCycleHop: Track = {
            ...mockTrack,
            id: 'cycle-hop',
            name: 'Indirect Cycle Track',
            midiOutputTrackId: 'cycle-direct',
        };
        render(
            <TrackMidiOutputSection
                track={mockTrack}
                allTracks={[
                    mockTrack,
                    ...mockAllTracks.slice(1),
                    audioTrack,
                    busTrack,
                    disabledTrack,
                    frozenTrack,
                    staleFrozenTrack,
                    errorFrozenTrack,
                    freezingTrack,
                    staleUnfrozenFlagTrack,
                    errorUnfrozenFlagTrack,
                    directCycleTrack,
                    indirectCycleHop,
                ]}
            />
        );
        const options = screen.getAllByRole('option').map((opt) => opt.textContent);
        expect(options).toEqual(['No MIDI routing', 'Destination Track']);
    });

    it('should dispatch setMidiOutput via executeUserAppAction when a destination is selected', () => {
        render(<TrackMidiOutputSection track={mockTrack} allTracks={mockAllTracks} />);
        fireEvent.change(getDestinationSelect(), { target: { value: 'track-2' } });
        expect(mockExecuteUserAppAction).toHaveBeenCalledWith({
            type: 'setMidiOutput',
            payload: { trackId: 'track-1', destinationTrackId: 'track-2' },
        });
    });

    it('should dispatch clearMidiOutput via executeUserAppAction when "No MIDI routing" is selected', () => {
        const trackWithOutput = { ...mockTrack, midiOutputTrackId: 'track-2' };
        render(<TrackMidiOutputSection track={trackWithOutput} allTracks={mockAllTracks} />);
        fireEvent.change(getDestinationSelect(), { target: { value: '' } });
        expect(mockExecuteUserAppAction).toHaveBeenCalledWith({
            type: 'clearMidiOutput',
            payload: { trackId: 'track-1' },
        });
    });

    it('should render follow chord track checkbox', () => {
        render(<TrackMidiOutputSection track={mockTrack} allTracks={mockAllTracks} />);
        expect(getFollowChordCheckbox()).toBeInTheDocument();
    });

    it('should show follow chord track as unchecked by default', () => {
        render(<TrackMidiOutputSection track={mockTrack} allTracks={mockAllTracks} />);
        expect(getFollowChordCheckbox()).not.toBeChecked();
    });

    it('should show follow chord track as checked when enabled', () => {
        const trackWithFollow = { ...mockTrack, followChordTrack: true };
        render(<TrackMidiOutputSection track={trackWithFollow} allTracks={mockAllTracks} />);
        expect(getFollowChordCheckbox()).toBeChecked();
    });

    it('should call toggleChordTrackFollow when checkbox is clicked', () => {
        render(<TrackMidiOutputSection track={mockTrack} allTracks={mockAllTracks} />);
        fireEvent.click(getFollowChordCheckbox());
        expect(mockToggleChordTrackFollow).toHaveBeenCalledWith('track-1');
    });

    it('should render two surface cards', () => {
        render(<TrackMidiOutputSection track={mockTrack} allTracks={mockAllTracks} />);
        const surfaceCards = screen.getAllByTestId('surface-card');
        expect(surfaceCards.length).toBe(2);
    });

    it('should show routing description when output is set', () => {
        const trackWithOutput = { ...mockTrack, midiOutputTrackId: 'track-2' };
        render(<TrackMidiOutputSection track={trackWithOutput} allTracks={mockAllTracks} />);
        expect(screen.getByText(/MIDI events from this track are routed/i)).toBeInTheDocument();
    });

    it('renders a disabled fallback option and unavailable notice for missing, disabled, frozen, non-MIDI, or cyclic routes and allows clearing', () => {
        const cases: Array<{ name: string; targetId: string; tracks: Track[]; label: string }> = [
            {
                name: 'missing',
                targetId: 'missing-track',
                tracks: [mockTrack],
                label: 'Unavailable (missing track)',
            },
            {
                name: 'disabled',
                targetId: 'disabled-dest',
                tracks: [mockTrack, { ...mockTrack, id: 'disabled-dest', name: 'Disabled Dest', disabled: true }],
                label: 'Unavailable (Disabled Dest)',
            },
            {
                name: 'frozen',
                targetId: 'frozen-dest',
                tracks: [
                    mockTrack,
                    {
                        ...mockTrack,
                        id: 'frozen-dest',
                        name: 'Frozen Dest',
                        frozen: true,
                        freezeState: { status: 'frozen', frozenBufferId: 'buf-1' },
                    },
                ],
                label: 'Unavailable (Frozen Dest)',
            },
            {
                name: 'frozen stale',
                targetId: 'stale-dest',
                tracks: [
                    mockTrack,
                    {
                        ...mockTrack,
                        id: 'stale-dest',
                        name: 'Stale Dest',
                        frozen: true,
                        freezeState: { status: 'stale', frozenBufferId: 'buf-stale' },
                    },
                ],
                label: 'Unavailable (Stale Dest)',
            },
            {
                name: 'frozen error',
                targetId: 'error-dest',
                tracks: [
                    mockTrack,
                    {
                        ...mockTrack,
                        id: 'error-dest',
                        name: 'Error Dest',
                        frozen: true,
                        freezeState: { status: 'error', errorMessage: 'Freeze failed' },
                    },
                ],
                label: 'Unavailable (Error Dest)',
            },
            {
                name: 'stale without frozen flag',
                targetId: 'stale-unfrozen-dest',
                tracks: [
                    mockTrack,
                    {
                        ...mockTrack,
                        id: 'stale-unfrozen-dest',
                        name: 'Stale Unfrozen Dest',
                        frozen: false,
                        freezeState: { status: 'stale', frozenBufferId: 'buf-stale' },
                    },
                ],
                label: 'Unavailable (Stale Unfrozen Dest)',
            },
            {
                name: 'error without frozen flag',
                targetId: 'error-unfrozen-dest',
                tracks: [
                    mockTrack,
                    {
                        ...mockTrack,
                        id: 'error-unfrozen-dest',
                        name: 'Error Unfrozen Dest',
                        frozen: false,
                        freezeState: { status: 'error', errorMessage: 'Freeze failed' },
                    },
                ],
                label: 'Unavailable (Error Unfrozen Dest)',
            },
            {
                name: 'freezing',
                targetId: 'freezing-dest',
                tracks: [
                    mockTrack,
                    {
                        ...mockTrack,
                        id: 'freezing-dest',
                        name: 'Freezing Dest',
                        freezeState: { status: 'freezing', renderProgress: 0.5 },
                    },
                ],
                label: 'Unavailable (Freezing Dest)',
            },
            {
                name: 'non-MIDI',
                targetId: 'audio-dest',
                tracks: [mockTrack, { ...mockTrack, id: 'audio-dest', name: 'Audio Dest', kind: 'audio' }],
                label: 'Unavailable (Audio Dest)',
            },
            {
                name: 'cyclic',
                targetId: 'cycle-dest',
                tracks: [
                    mockTrack,
                    { ...mockTrack, id: 'cycle-dest', name: 'Cycle Dest', midiOutputTrackId: 'track-1' },
                ],
                label: 'Unavailable (Cycle Dest)',
            },
        ];

        for (const scenario of cases) {
            mockExecuteUserAppAction.mockClear();
            const sourceTrack = { ...mockTrack, midiOutputTrackId: scenario.targetId };
            const { unmount } = render(
                <TrackMidiOutputSection track={sourceTrack} allTracks={[sourceTrack, ...scenario.tracks.slice(1)]} />
            );
            const select = getDestinationSelect();
            expect(select.value).toBe(scenario.targetId);
            expect(select.selectedIndex).toBeGreaterThan(0);
            const fallbackOption = screen.getByRole<HTMLOptionElement>('option', { name: scenario.label });
            expect(fallbackOption.disabled).toBe(true);
            expect(screen.getByText(/MIDI routing unavailable/i)).toBeInTheDocument();
            expect(screen.queryByText(/MIDI events from this track are routed/i)).not.toBeInTheDocument();

            fireEvent.change(select, { target: { value: '' } });
            expect(mockExecuteUserAppAction).toHaveBeenCalledWith({
                type: 'clearMidiOutput',
                payload: { trackId: 'track-1' },
            });
            unmount();
        }
    });

    it('shows the warning notice for a multi-hop downstream broken chain (A -> B -> C where C is unavailable)', () => {
        const cases: Array<{ name: string; hopTarget: string; tailTracks: Track[] }> = [
            { name: 'missing', hopTarget: 'missing-c', tailTracks: [] },
            {
                name: 'disabled',
                hopTarget: 'disabled-c',
                tailTracks: [{ ...mockTrack, id: 'disabled-c', name: 'Disabled C', disabled: true }],
            },
            {
                name: 'frozen',
                hopTarget: 'frozen-c',
                tailTracks: [
                    {
                        ...mockTrack,
                        id: 'frozen-c',
                        name: 'Frozen C',
                        frozen: true,
                        freezeState: { status: 'frozen', frozenBufferId: 'buf-c' },
                    },
                ],
            },
            {
                name: 'frozen stale',
                hopTarget: 'stale-c',
                tailTracks: [
                    {
                        ...mockTrack,
                        id: 'stale-c',
                        name: 'Stale C',
                        frozen: true,
                        freezeState: { status: 'stale', frozenBufferId: 'buf-stale-c' },
                    },
                ],
            },
            {
                name: 'frozen error',
                hopTarget: 'error-c',
                tailTracks: [
                    {
                        ...mockTrack,
                        id: 'error-c',
                        name: 'Error C',
                        frozen: true,
                        freezeState: { status: 'error', errorMessage: 'Freeze failed' },
                    },
                ],
            },
            {
                name: 'freezing',
                hopTarget: 'freezing-c',
                tailTracks: [
                    {
                        ...mockTrack,
                        id: 'freezing-c',
                        name: 'Freezing C',
                        freezeState: { status: 'freezing', renderProgress: 0.5 },
                    },
                ],
            },
        ];

        for (const scenario of cases) {
            const sourceTrack = { ...mockTrack, midiOutputTrackId: 'track-b' };
            const hopTrack = { ...mockTrack, id: 'track-b', name: 'Track B', midiOutputTrackId: scenario.hopTarget };
            const { unmount } = render(
                <TrackMidiOutputSection
                    track={sourceTrack}
                    allTracks={[sourceTrack, hopTrack, ...scenario.tailTracks]}
                />
            );

            const notice = screen.getByText(/MIDI routing unavailable/i);
            expect(notice).toBeInTheDocument();
            expect(notice).toHaveClass('text-state-warning');
            expect(screen.queryByText(/MIDI events from this track are routed/i)).not.toBeInTheDocument();
            unmount();
        }
    });
});
