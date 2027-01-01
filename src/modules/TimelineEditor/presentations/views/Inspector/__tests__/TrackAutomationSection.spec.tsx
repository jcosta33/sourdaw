import { screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { executeUserAppAction } from '#/modules/Command/useCases';

import { renderWithOpenRows as render } from '../../../../__tests__/foldRows';
import { TrackAutomationSection } from '../TrackAutomationSection';

import type { Track } from '../../../../models/TrackViewTypes';

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));
vi.mock('#/modules/Project/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/useCases')>()),
    captureProjectTransitionAuthority: () => ({ isCurrent: () => true }),
}));

// Mock external dependencies
const mockGetBuiltinPlugins = vi.fn(() => []);
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        getBuiltinPlugins: () => mockGetBuiltinPlugins(),
    };
});

const mockAddAutomationLane = vi.fn();
const mockToggleAutomationVisibility = vi.fn();
const mockRemoveAutomationLane = vi.fn();
vi.mock('#/modules/Automation/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/useCases')>();
    return {
        ...actual,
        addAutomationLane: (...args: unknown[]) => mockAddAutomationLane(...args),
        toggleAutomationVisibility: (...args: unknown[]) => mockToggleAutomationVisibility(...args),
        removeAutomationLane: (...args: unknown[]) => mockRemoveAutomationLane(...args),
    };
});

type AutomationLaneFixture = {
    id: string;
    trackId: string;
    parameterId: string;
    parameterName: string;
    visible: boolean;
};
const mockUseStore = vi.fn((_store: unknown, _defaultState: unknown): { lanes: AutomationLaneFixture[] } => ({
    lanes: [],
}));
vi.mock('#/infra/store/useStore', () => ({
    useStore: (store: unknown, defaultState: unknown) => mockUseStore(store, defaultState),
}));

vi.mock('#/components/daw/DawEmptyState', () => ({
    DawEmptyState: ({ title }: { title: string }) => <div data-testid="empty-state">{title}</div>,
}));

vi.mock('#/components/daw/DawHeaderBand', () => ({
    DawHeaderBand: ({ title, actions }: { title?: string; actions?: React.ReactNode }) => (
        <div data-testid="header-band">
            <span>{title}</span>
            {actions ? <div data-testid="header-actions">{actions}</div> : null}
        </div>
    ),
}));

vi.mock('#/components/daw/DawMenuParts', () => ({
    DawMenuSectionLabel: ({ children }: { children: React.ReactNode }) => (
        <div data-testid="menu-label">{children}</div>
    ),
    DawMenuSeparator: () => <hr data-testid="menu-separator" />,
}));

vi.mock('#/components/ui/button', () => ({
    Button: ({
        children,
        variant,
        size,
        asChild: _asChild,
        ...props
    }: React.ComponentProps<'button'> & { variant?: string; size?: string; asChild?: boolean }) => (
        <button type="button" data-testid="button" data-variant={variant} data-size={size} {...props}>
            {children}
        </button>
    ),
}));

vi.mock('../../../components/Inspector/SurfaceCard', () => ({
    SurfaceCard: ({ children }: { children: React.ReactNode }) => <div data-testid="surface-card">{children}</div>,
}));

describe('TrackAutomationSection', () => {
    const mockTrack: Track = {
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
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mockUseStore.mockReturnValue({ lanes: [] });
    });

    it('should render without crashing', () => {
        render(<TrackAutomationSection track={mockTrack} />);
        expect(screen.getByTestId('header-band')).toHaveTextContent('Automation');
    });

    it('should show empty state when no automation lanes exist', () => {
        render(<TrackAutomationSection track={mockTrack} />);
        expect(screen.getByText(/No automation lanes yet/i)).toBeInTheDocument();
    });

    it('should render add button', () => {
        render(<TrackAutomationSection track={mockTrack} />);
        expect(screen.getByLabelText(/Add automation lane/i)).toBeInTheDocument();
    });

    it('should render automation lanes when they exist', () => {
        mockUseStore.mockReturnValue({
            lanes: [{ id: 'lane-1', trackId: 'track-1', parameterId: 'gain', parameterName: 'Gain', visible: true }],
        });
        render(<TrackAutomationSection track={mockTrack} />);
        expect(screen.getByText('Gain')).toBeInTheDocument();
    });

    it('should render show/hide button for each lane', () => {
        mockUseStore.mockReturnValue({
            lanes: [{ id: 'lane-1', trackId: 'track-1', parameterId: 'gain', parameterName: 'Gain', visible: true }],
        });
        render(<TrackAutomationSection track={mockTrack} />);
        expect(screen.getByLabelText('Hide')).toBeInTheDocument();
    });

    it('should render remove button for each lane', () => {
        mockUseStore.mockReturnValue({
            lanes: [{ id: 'lane-1', trackId: 'track-1', parameterId: 'gain', parameterName: 'Gain', visible: true }],
        });
        render(<TrackAutomationSection track={mockTrack} />);
        expect(screen.getByLabelText('Remove lane')).toBeInTheDocument();
    });

    it('should call toggleAutomationVisibility when show/hide is clicked', () => {
        mockUseStore.mockReturnValue({
            lanes: [{ id: 'lane-1', trackId: 'track-1', parameterId: 'gain', parameterName: 'Gain', visible: true }],
        });
        render(<TrackAutomationSection track={mockTrack} />);
        fireEvent.click(screen.getByLabelText('Hide'));
        expect(mockToggleAutomationVisibility).toHaveBeenCalledWith('lane-1');
    });

    it('should call removeAutomationLane when remove is clicked', () => {
        mockUseStore.mockReturnValue({
            lanes: [{ id: 'lane-1', trackId: 'track-1', parameterId: 'gain', parameterName: 'Gain', visible: true }],
        });
        render(<TrackAutomationSection track={mockTrack} />);
        fireEvent.click(screen.getByLabelText('Remove lane'));
        expect(mockRemoveAutomationLane).toHaveBeenCalledWith('lane-1');
    });

    it('writes a parameter row quietly until it is acted on', () => {
        render(<TrackAutomationSection track={mockTrack} />);
        fireEvent.click(screen.getByRole('button', { name: 'Add automation lane' }));

        expect(screen.getByRole('menuitem', { name: 'Gain' })).toHaveClass(
            'text-text-secondary',
            'hover:text-text-primary',
            'focus-visible:text-text-primary'
        );
    });

    it('identifies an existing Gain lane and leaves it alone', () => {
        mockUseStore.mockReturnValue({
            lanes: [{ id: 'gain-1', trackId: 'track-1', parameterId: 'gain', parameterName: 'Gain', visible: true }],
        });
        render(<TrackAutomationSection track={mockTrack} />);
        fireEvent.click(screen.getByRole('button', { name: 'Add automation lane' }));
        const existing = screen.getByRole('menuitem', { name: /Gain.*existing lane/i });
        expect(existing).toBeDisabled();
        expect(screen.getByText('Existing lane')).toHaveClass('text-text-secondary!');
        fireEvent.click(existing);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('distinguishes a track control from the same parameter on an instrument and identifies equivalent device targets', () => {
        const track = {
            ...mockTrack,
            devices: [
                {
                    id: 'sampler-a',
                    name: 'Crumbs',
                    type: 'cRuMbS',
                    parameterValues: { gain: 0, tune: 0 },
                    bypassed: false,
                },
            ],
        };
        mockUseStore.mockReturnValue({
            lanes: [
                {
                    id: 'sampler-gain',
                    trackId: track.id,
                    parameterId: 'sampler-a:gain',
                    parameterName: 'Sampler gain',
                    visible: true,
                },
                {
                    id: 'sampler-tune',
                    trackId: track.id,
                    parameterId: 'cRuMbS:tune',
                    parameterName: 'Sampler tune',
                    visible: true,
                },
            ],
        });
        render(<TrackAutomationSection track={track} />);
        fireEvent.click(screen.getByRole('button', { name: 'Add automation lane' }));
        const trackGain = screen.getByText('Track').nextElementSibling;
        expect(trackGain).toHaveAccessibleName('Gain');
        expect(trackGain).toBeEnabled();
        expect(screen.getByRole('menuitem', { name: /Tune.*existing lane/i })).toBeDisabled();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('dispatches the selected target and explains a refused creation', async () => {
        render(<TrackAutomationSection track={mockTrack} />);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();

        fireEvent.click(screen.getByLabelText(/Add automation lane/i));
        expect(screen.getByRole('menu', { name: /Add automation lane/i })).toBeInTheDocument();

        const gainOption = screen.getByRole('menuitem', { name: 'Gain' });
        expect(gainOption).toBeInTheDocument();

        fireEvent.click(gainOption);
        expect(executeUserAppAction).toHaveBeenCalledWith(
            {
                type: 'addAutomationLane',
                payload: expect.objectContaining({ trackId: 'track-1', parameterId: 'gain', parameterName: 'Gain' }),
            },
            expect.anything()
        );
        expect(await screen.findByRole('alert')).toHaveTextContent(/Gain.*try again/i);
        expect(screen.getByText('No automation lanes yet')).toBeInTheDocument();
    });

    it('omits Pan from the add automation lane menu for VCA tracks', () => {
        const vcaTrack: Track = { ...mockTrack, id: 'vca-1', name: 'Drums VCA', kind: 'vca' };
        render(<TrackAutomationSection track={vcaTrack} />);

        fireEvent.click(screen.getByLabelText(/Add automation lane/i));

        expect(screen.getByRole('menuitem', { name: 'Gain' })).toBeInTheDocument();
        expect(screen.queryByRole('menuitem', { name: 'Pan' })).not.toBeInTheDocument();
    });
});
