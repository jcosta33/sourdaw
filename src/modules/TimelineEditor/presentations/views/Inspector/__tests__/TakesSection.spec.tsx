import { screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { renderWithOpenRows as render } from '../../../../__tests__/foldRows';
import { TakesSection } from '../TakesSection';

// Mock external dependencies
const mockSelectTake = vi.fn();
const mockSetCompRegion = vi.fn();
const mockFlattenComp = vi.fn();
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        selectTake: (...args: unknown[]) => mockSelectTake(...args),
        setCompRegion: (...args: unknown[]) => mockSetCompRegion(...args),
        flattenComp: (...args: unknown[]) => mockFlattenComp(...args),
    };
});

type TakeFixture = { id: string; name: string; startBeat: number; endBeat: number; selected: boolean };
type TakeLanesStateFixture = { lanes: { trackId: string; takes: TakeFixture[] }[] };
type MeterFixture = {
    changes: Array<{ id: string; beat: number; numerator: number; denominator: number }>;
    defaultNumerator: number;
    defaultDenominator: number;
};
const mockUseStore = vi.fn((_store: unknown, _defaultState: unknown): TakeLanesStateFixture => ({ lanes: [] }));
const { mockMeterInput } = vi.hoisted(() => ({
    mockMeterInput: vi.fn((): MeterFixture => ({ changes: [], defaultNumerator: 4, defaultDenominator: 4 })),
}));
vi.mock('#/infra/store/useStore', () => ({
    useStore: (store: unknown, defaultState: unknown) => mockUseStore(store, defaultState),
}));
vi.mock('#/modules/TimelineEditor/presentations/hooks/useMeterInput', () => ({
    useMeterInput: () => mockMeterInput(),
}));

vi.mock('#/components/daw/DawHeaderBand', () => ({
    DawHeaderBand: ({ title, actions }: { title?: string; actions?: React.ReactNode }) => (
        <div data-testid="header-band">
            <span>{title}</span>
            {actions ? <div data-testid="header-actions">{actions}</div> : null}
        </div>
    ),
}));

vi.mock('#/components/daw/DawMicroBadge', () => ({
    DawMicroBadge: ({ children, tone }: { children: React.ReactNode; tone?: string }) => (
        <span data-testid="micro-badge" data-tone={tone}>
            {children}
        </span>
    ),
}));

vi.mock('#/components/ui/button', () => ({
    Button: ({
        children,
        variant,
        size: _size,
        ...props
    }: React.ComponentProps<'button'> & { variant?: string; size?: string }) => (
        <button data-testid="button" data-variant={variant} {...props}>
            {children}
        </button>
    ),
}));

vi.mock('../../../components/Inspector/ChoiceCard', () => ({
    ChoiceCard: ({
        children,
        selected,
        onClick,
    }: {
        children: React.ReactNode;
        selected?: boolean;
        onClick?: () => void;
    }) => (
        <div data-testid="choice-card" data-selected={selected} onClick={onClick}>
            {children}
        </div>
    ),
}));

vi.mock('../../../components/Inspector/MetaText', () => ({
    MetaText: ({ children }: { children: React.ReactNode }) => <span data-testid="meta-text">{children}</span>,
}));

describe('TakesSection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockMeterInput.mockReturnValue({ changes: [], defaultNumerator: 4, defaultDenominator: 4 });
    });

    it('should return null when no takes exist for track', () => {
        mockUseStore.mockReturnValue({ lanes: [] });
        const { container } = render(<TakesSection trackId="track-1" />);
        expect(container.firstChild).toBeNull();
    });

    it('should return null when lane has no takes', () => {
        mockUseStore.mockReturnValue({ lanes: [{ trackId: 'track-1', takes: [] }] });
        const { container } = render(<TakesSection trackId="track-1" />);
        expect(container.firstChild).toBeNull();
    });

    it('should render without crashing when takes exist', () => {
        mockUseStore.mockReturnValue({
            lanes: [
                {
                    trackId: 'track-1',
                    takes: [{ id: 'take-1', name: 'Take 1', startBeat: 0, endBeat: 16, selected: true }],
                },
            ],
        });
        render(<TakesSection trackId="track-1" />);
        expect(screen.getByRole('button', { name: 'Takes 1' })).toBeInTheDocument();
    });

    it('should display take count in header', () => {
        mockUseStore.mockReturnValue({
            lanes: [
                {
                    trackId: 'track-1',
                    takes: [
                        { id: 'take-1', name: 'Take 1', startBeat: 0, endBeat: 16, selected: true },
                        { id: 'take-2', name: 'Take 2', startBeat: 16, endBeat: 32, selected: false },
                    ],
                },
            ],
        });
        render(<TakesSection trackId="track-1" />);
        expect(screen.getByRole('button', { name: 'Takes 2' })).toBeInTheDocument();
    });

    it('should display take names', () => {
        mockUseStore.mockReturnValue({
            lanes: [
                {
                    trackId: 'track-1',
                    takes: [{ id: 'take-1', name: 'Take 1', startBeat: 0, endBeat: 16, selected: true }],
                },
            ],
        });
        render(<TakesSection trackId="track-1" />);
        expect(screen.getByText('Take 1')).toBeInTheDocument();
    });

    it('should display take ranges as musical positions', () => {
        mockUseStore.mockReturnValue({
            lanes: [
                {
                    trackId: 'track-1',
                    takes: [{ id: 'take-1', name: 'Take 1', startBeat: 0, endBeat: 16, selected: true }],
                },
            ],
        });
        render(<TakesSection trackId="track-1" />);
        expect(screen.getByText('1.1.1–5.1.1')).toBeInTheDocument();
    });

    it('should format the reported fractional take ranges through the project meter', () => {
        mockUseStore.mockReturnValue({
            lanes: [
                {
                    trackId: 'track-1',
                    takes: [
                        { id: 'take-2', name: 'Take 2', startBeat: 24, endBeat: 28.59600000000046, selected: true },
                        {
                            id: 'take-3',
                            name: 'Take 3',
                            startBeat: 24.166666666666668,
                            endBeat: 32,
                            selected: false,
                        },
                    ],
                },
            ],
        });
        render(<TakesSection trackId="track-1" />);
        expect(screen.getByText('7.1.1–8.1.3')).toBeInTheDocument();
        expect(screen.getByText('7.1.1–9.1.1')).toBeInTheDocument();
        expect(screen.queryByText(/28\.596/)).not.toBeInTheDocument();
    });

    it('should use later meter changes when formatting take ranges', () => {
        mockMeterInput.mockReturnValue({
            changes: [{ id: 'ts-1', beat: 8, numerator: 3, denominator: 4 }],
            defaultNumerator: 4,
            defaultDenominator: 4,
        });
        mockUseStore.mockReturnValue({
            lanes: [
                {
                    trackId: 'track-1',
                    takes: [{ id: 'take-1', name: 'Take 1', startBeat: 8, endBeat: 11, selected: true }],
                },
            ],
        });
        render(<TakesSection trackId="track-1" />);
        expect(screen.getByText('3.1.1–4.1.1')).toBeInTheDocument();
    });

    it('should show active badge for selected take', () => {
        mockUseStore.mockReturnValue({
            lanes: [
                {
                    trackId: 'track-1',
                    takes: [{ id: 'take-1', name: 'Take 1', startBeat: 0, endBeat: 16, selected: true }],
                },
            ],
        });
        render(<TakesSection trackId="track-1" />);
        expect(screen.getByText('Active')).toBeInTheDocument();
    });

    it('should show set active button for non-selected takes', () => {
        mockUseStore.mockReturnValue({
            lanes: [
                {
                    trackId: 'track-1',
                    takes: [
                        { id: 'take-1', name: 'Take 1', startBeat: 0, endBeat: 16, selected: true },
                        { id: 'take-2', name: 'Take 2', startBeat: 16, endBeat: 32, selected: false },
                    ],
                },
            ],
        });
        render(<TakesSection trackId="track-1" />);
        expect(screen.getByText('Set Active')).toBeInTheDocument();
    });

    it('awaits selectTake before writing the precise comp region when set active is clicked', async () => {
        mockUseStore.mockReturnValue({
            lanes: [
                {
                    trackId: 'track-1',
                    takes: [
                        { id: 'take-1', name: 'Take 1', startBeat: 0, endBeat: 16, selected: true },
                        {
                            id: 'take-2',
                            name: 'Take 2',
                            startBeat: 24,
                            endBeat: 28.59600000000046,
                            selected: false,
                        },
                    ],
                },
            ],
        });
        // The dispatch is async and the region write is ordered after it
        // settles, so hold the selection open and observe the ordering.
        let settleSelection: (() => void) | undefined;
        mockSelectTake.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    settleSelection = resolve;
                })
        );
        render(<TakesSection trackId="track-1" />);
        const setActiveButton = screen.getByText('Set Active');
        fireEvent.click(setActiveButton);

        expect(mockSelectTake).toHaveBeenCalledWith('track-1', 'take-2');
        expect(mockSetCompRegion).not.toHaveBeenCalled();

        settleSelection?.();
        await vi.waitFor(() =>
            expect(mockSetCompRegion).toHaveBeenCalledWith('track-1', {
                takeId: 'take-2',
                startBeat: 24,
                endBeat: 28.59600000000046,
            })
        );
    });

    it('should call flattenComp when flatten button is clicked', () => {
        mockUseStore.mockReturnValue({
            lanes: [
                {
                    trackId: 'track-1',
                    takes: [{ id: 'take-1', name: 'Take 1', startBeat: 0, endBeat: 16, selected: true }],
                },
            ],
        });
        render(<TakesSection trackId="track-1" />);
        const flattenButton = screen.getByText('Flatten');
        fireEvent.click(flattenButton);
        expect(mockFlattenComp).toHaveBeenCalledWith('track-1');
    });
});
