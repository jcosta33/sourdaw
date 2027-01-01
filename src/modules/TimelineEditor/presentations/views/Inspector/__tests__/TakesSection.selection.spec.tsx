import { describe, expect, it, vi } from 'vitest';

import { renderWithOpenRows as render } from '../../../../__tests__/foldRows';
import { TakesSection } from '../TakesSection';

type TakeFixture = { id: string; name: string; startBeat: number; endBeat: number; selected: boolean };
type TakeLanesStateFixture = { lanes: { trackId: string; takes: TakeFixture[] }[] };

const { mockUseStore } = vi.hoisted(() => ({
    mockUseStore: vi.fn((): TakeLanesStateFixture => ({ lanes: [] })),
}));
vi.mock('#/infra/store/useStore', () => ({ useStore: mockUseStore }));
vi.mock('#/modules/TimelineEditor/presentations/hooks/useMeterInput', () => ({
    useMeterInput: () => ({ changes: [], defaultNumerator: 4, defaultDenominator: 4 }),
}));

const lanesWithSelected = (selectedTakeId: string): TakeLanesStateFixture => ({
    lanes: [
        {
            trackId: 'track-1',
            takes: ['take-1', 'take-2', 'take-3'].map((id, index) => ({
                id,
                name: `Take ${index + 1}`,
                startBeat: index * 16,
                endBeat: (index + 1) * 16,
                selected: id === selectedTakeId,
            })),
        },
    ],
});

describe('TakesSection selection announcement', () => {
    it('marks only the selected take as current and moves the mark with the selection', () => {
        mockUseStore.mockReturnValue(lanesWithSelected('take-2'));
        const { container, rerender } = render(<TakesSection trackId="track-1" />);

        const current = container.querySelectorAll('[aria-current="true"]');
        expect(current).toHaveLength(1);
        expect(current[0]).toHaveTextContent('Take 2');

        mockUseStore.mockReturnValue(lanesWithSelected('take-3'));
        rerender(<TakesSection trackId="track-1" />);

        const moved = container.querySelectorAll('[aria-current="true"]');
        expect(moved).toHaveLength(1);
        expect(moved[0]).toHaveTextContent('Take 3');
    });
});
