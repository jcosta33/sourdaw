import { screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';

import { renderWithOpenRows as render } from '../../../../__tests__/foldRows';
import { TrackVcaSection } from '../TrackVcaSection';

import type { Track } from '../../../../models/TrackViewTypes';

const mockExecuteUserAppAction = vi.fn<(...args: unknown[]) => Promise<void>>();
const mockExecuteUserAppActionBatch = vi.fn<(...args: unknown[]) => Promise<void>>();
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: (...args: unknown[]) => mockExecuteUserAppAction(...args),
    executeUserAppActionBatch: (...args: unknown[]) => mockExecuteUserAppActionBatch(...args),
}));

vi.mock('#/components/daw/DawCompactSelect', () => ({
    DawCompactSelect: ({
        value,
        onChange,
        children,
        'aria-label': ariaLabel,
    }: {
        value: string;
        onChange: (e: React.ChangeEvent<HTMLSelectElement>) => void;
        children: React.ReactNode;
        'aria-label'?: string;
    }) => (
        <select data-testid="select" aria-label={ariaLabel} value={value} onChange={onChange}>
            {children}
        </select>
    ),
}));

vi.mock('#/components/daw/DawHeaderBand', () => ({
    DawHeaderBand: ({ title, actions }: { title?: string; actions?: React.ReactNode }) => (
        <div data-testid="header-band">
            <span>{title}</span>
            {actions ? <div data-testid="header-actions">{actions}</div> : null}
        </div>
    ),
}));

vi.mock('#/components/ui/button', () => ({
    Button: ({
        children,
        variant: _variant,
        size: _size,
        ...props
    }: React.ComponentProps<'button'> & { variant?: string; size?: string }) => (
        <button data-testid="button" {...props}>
            {children}
        </button>
    ),
}));

vi.mock('../../../components/Inspector/SurfaceCard', () => ({
    SurfaceCard: ({ children }: { children: React.ReactNode }) => <div data-testid="surface-card">{children}</div>,
}));

function makeTrack(overrides: Partial<Track> = {}): Track {
    return {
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
        ...overrides,
    };
}

describe('TrackVcaSection', () => {
    const mockTrack = makeTrack();

    beforeEach(() => {
        vi.clearAllMocks();
        mockExecuteUserAppAction.mockResolvedValue(undefined);
        mockExecuteUserAppActionBatch.mockResolvedValue(undefined);
        trackStore.set({ tracks: [mockTrack], selectedTrackId: null, ghostClips: [] });
    });

    const setTracks = (tracks: Track[]): void => {
        trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
    };

    it('returns null for master tracks', () => {
        const masterTrack = makeTrack({ id: 'master', name: 'Master', kind: 'master' });
        const { container } = render(<TrackVcaSection track={masterTrack} />);
        expect(container.firstChild).toBeNull();
    });

    it('renders the VCA track header, select with None option, and create button for member tracks', () => {
        render(<TrackVcaSection track={mockTrack} />);
        expect(screen.getByText('VCA Track')).toBeInTheDocument();
        expect(screen.getByLabelText('VCA track')).toBeInTheDocument();
        // Once at the row's edge and once as the select's option.
        expect(screen.getAllByText('None')).toHaveLength(2);
        expect(screen.getByLabelText('Create VCA track')).toBeInTheDocument();
        expect(screen.getByTestId('surface-card')).toBeInTheDocument();
    });

    it('lists canonical VCA tracks by name in the dropdown', () => {
        setTracks([
            mockTrack,
            makeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' }),
            makeTrack({ id: 'vca-2', name: 'Vocals VCA', kind: 'vca' }),
            makeTrack({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
        ]);
        render(<TrackVcaSection track={mockTrack} />);
        expect(screen.getByText('Drums VCA')).toBeInTheDocument();
        expect(screen.getByText('Vocals VCA')).toBeInTheDocument();
        expect(screen.queryByText('Drum Bus')).not.toBeInTheDocument();
    });

    it('dispatches an atomic addTrack(vca) + setTrackVca batch when create is clicked', () => {
        setTracks([mockTrack]);
        render(<TrackVcaSection track={mockTrack} />);
        fireEvent.click(screen.getByLabelText('Create VCA track'));

        expect(mockExecuteUserAppActionBatch).toHaveBeenCalledTimes(1);
        const [actions, options] = mockExecuteUserAppActionBatch.mock.calls[0] as [
            Array<{ type: string; payload: Record<string, unknown> }>,
            { groupLabel?: string; shouldExecute?: () => boolean },
        ];
        expect(actions).toHaveLength(2);
        expect(actions[0]).toMatchObject({
            type: 'addTrack',
            payload: { name: 'VCA 1', kind: 'vca', select: false },
        });
        expect(actions[0]?.payload.id).toEqual(expect.any(String));
        expect(actions[1]).toEqual({
            type: 'setTrackVca',
            payload: {
                trackId: 'track-1',
                vcaTrackId: actions[0]?.payload.id,
                expectedVcaTrackId: null,
            },
        });
        expect(options).toEqual({
            groupLabel: 'Create VCA 1 and assign track',
            shouldExecute: expect.any(Function),
        });
    });

    it('dispatches setTrackVca when a VCA track is selected', () => {
        setTracks([mockTrack, makeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' })]);
        render(<TrackVcaSection track={mockTrack} />);
        fireEvent.change(screen.getByTestId('select'), { target: { value: 'vca-1' } });
        expect(mockExecuteUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setTrackVca',
                payload: { trackId: 'track-1', vcaTrackId: 'vca-1', expectedVcaTrackId: null },
            },
            { shouldExecute: expect.any(Function) }
        );
    });

    it('dispatches setTrackVca with null when "None" is selected', () => {
        const trackWithVca = makeTrack({ vcaGroupId: 'vca-1' });
        setTracks([trackWithVca, makeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' })]);
        render(<TrackVcaSection track={trackWithVca} />);
        fireEvent.change(screen.getByTestId('select'), { target: { value: '' } });
        expect(mockExecuteUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setTrackVca',
                payload: { trackId: 'track-1', vcaTrackId: null, expectedVcaTrackId: 'vca-1' },
            },
            { shouldExecute: expect.any(Function) }
        );
    });

    it('renders a read-only Assigned Tracks list with empty state when inspecting a VCA track', () => {
        const vcaTrack = makeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' });
        setTracks([vcaTrack, mockTrack]);
        render(<TrackVcaSection track={vcaTrack} />);

        expect(screen.getByTestId('vca-members-section')).toBeInTheDocument();
        expect(screen.getByText('Moves together')).toBeInTheDocument();
        expect(screen.getByText('No tracks assigned to this VCA.')).toBeInTheDocument();
        expect(screen.queryByTestId('select')).not.toBeInTheDocument();
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });

    it('renders assigned member tracks read-only when inspecting a VCA track with members', () => {
        const vcaTrack = makeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' });
        const kick = makeTrack({ id: 'kick', name: 'Kick', color: '#ff5555', vcaGroupId: 'vca-1' });
        const snare = makeTrack({ id: 'snare', name: 'Snare', color: '#55ff55', vcaGroupId: 'vca-1' });
        setTracks([vcaTrack, kick, snare, mockTrack]);
        render(<TrackVcaSection track={vcaTrack} />);

        expect(screen.getByTestId('vca-members-section')).toBeInTheDocument();
        const items = screen.getAllByRole('listitem');
        expect(items.map((item) => item.textContent)).toEqual(['Kick', 'Snare']);
        expect(screen.queryByText('Test Track')).not.toBeInTheDocument();
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
        expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    });
});
