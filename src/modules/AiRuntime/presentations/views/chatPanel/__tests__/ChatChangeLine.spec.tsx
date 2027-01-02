import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { type selectChatChangeLines } from '../../../../useCases/selectChatChangeLines';
import { ChatChangeLine } from '../ChatChangeLine';

vi.mock('../../../../useCases/aiHistoryActions', () => ({
    revertAiActionGroup: vi.fn(),
}));

type ChangeLine = NonNullable<ReturnType<ReturnType<typeof selectChatChangeLines>['get']>>;
type AppliedLine = Extract<ChangeLine, { state: 'applied' }>;

const appliedLine: AppliedLine = {
    state: 'applied',
    summary: { name: 'Keys', detail: 'Volume −4.2 dB', statesValue: true },
    changes: [{ id: 'change-1', text: { name: 'Keys', detail: 'Volume −4.2 dB', statesValue: true } }],
    group: {
        id: 'group-1',
        prompt: 'Turn down Keys',
        actions: [{ kind: 'appAction', actionType: 'setTrackGain', label: 'Volume −4.2 dB' }],
        groupId: 'history-group-1',
        timestamp: 1000,
        reverted: false,
    },
    changedSince: false,
    saysReport: true,
};

describe('ChatChangeLine', () => {
    it('paints the applied status dot with the declared state-success token', () => {
        render(<ChatChangeLine line={appliedLine} />);

        const group = screen.getByRole('group', { name: 'Change applied' });
        const appliedLabel = within(group).getByText('Applied');
        const dot = appliedLabel.querySelector('span[aria-hidden="true"]');

        expect(dot).not.toBeNull();
        expect(dot).toHaveClass('bg-(--color-state-success)');
        expect(dot).not.toHaveClass('bg-(--color-lamp-line-play)');
    });
});
