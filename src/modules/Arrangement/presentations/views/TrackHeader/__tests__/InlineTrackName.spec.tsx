import { render, screen, fireEvent, createEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { executeUserAppAction } from '#/modules/Command/useCases';

import { TrackDummy } from '../../../../__tests__/TrackDummy';
import { InlineTrackName } from '../InlineTrackName';

// Mock external dependencies
// The header rename dispatches through the command path (#4617); the
// assertions below pin the dispatched action, not the bare use case.
vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: vi.fn(),
}));

const mockTrack = TrackDummy.create({ id: 'track1', name: 'Test Track' });

describe('InlineTrackName', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render without crashing', () => {
        const { container } = render(<InlineTrackName track={mockTrack} />);
        expect(container.firstChild).toBeTruthy();
    });

    it('should render track name', () => {
        render(<InlineTrackName track={mockTrack} />);
        expect(screen.getByText('Test Track')).toBeInTheDocument();
    });

    it('draws the resting name in the name tone and in the primary tone while its row is hovered or selected', () => {
        render(<InlineTrackName track={mockTrack} />);
        const name = screen.getByText('Test Track');

        expect(name).toHaveClass(
            'text-text-name',
            'not-in-data-touch-pointer:group-hover/track-row:text-text-primary',
            'group-data-selected/track-row:text-text-primary'
        );
        expect(name).not.toHaveClass('text-text-primary');

        fireEvent.doubleClick(name);

        expect(screen.getByLabelText('Rename track Test Track')).toHaveClass('text-text-primary');
    });

    it("keeps a hidden track's name in the primary tone at rest, since its row is dimmed", () => {
        render(<InlineTrackName track={{ ...mockTrack, hidden: true }} />);
        const name = screen.getByText('Test Track');

        expect(name).toHaveClass('text-text-primary');
        expect(name).not.toHaveClass('text-text-name');
    });

    it('dims the name of a disabled track in every row state, and not of an enabled one', () => {
        const { rerender } = render(<InlineTrackName track={mockTrack} />);
        expect(screen.getByText('Test Track')).toHaveClass('text-text-name');
        expect(screen.getByText('Test Track')).not.toHaveClass('text-label-unavailable');

        rerender(<InlineTrackName track={{ ...mockTrack, disabled: true }} />);

        expect(screen.getByText('Test Track')).toHaveClass('text-label-unavailable');
        expect(screen.getByText('Test Track')).not.toHaveClass('text-text-name');
        expect(screen.getByText('Test Track')).not.toHaveClass(
            'not-in-data-touch-pointer:group-hover/track-row:text-text-primary'
        );
        expect(screen.getByText('Test Track')).not.toHaveClass('group-data-selected/track-row:text-text-primary');
    });

    it('should enter edit mode on double click', () => {
        render(<InlineTrackName track={mockTrack} />);
        const name = screen.getByText('Test Track');
        fireEvent.doubleClick(name);
        const input = screen.getByLabelText('Rename track Test Track');
        expect(input).toBeInTheDocument();
        expect(input).toHaveValue('Test Track');
    });

    it('should commit rename on Enter key', () => {
        render(<InlineTrackName track={mockTrack} />);
        const name = screen.getByText('Test Track');
        fireEvent.doubleClick(name);
        const input = screen.getByLabelText('Rename track Test Track');
        fireEvent.change(input, { target: { value: 'New Name' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(executeUserAppAction).toHaveBeenCalled();
    });

    it('retains the draft on composing Enter and commits it on plain Enter', () => {
        const onParentKeyDown = vi.fn();
        render(
            <div onKeyDown={onParentKeyDown}>
                <InlineTrackName track={mockTrack} />
            </div>
        );
        fireEvent.doubleClick(screen.getByText('Test Track'));
        const input = screen.getByLabelText('Rename track Test Track');
        fireEvent.change(input, { target: { value: 'New Name' } });

        fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(onParentKeyDown).not.toHaveBeenCalled();
        expect(input).toHaveValue('New Name');
        expect(input).toBeInTheDocument();

        fireEvent.keyDown(input, { key: 'Enter' });
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'renameTrack',
            payload: { trackId: 'track1', name: 'New Name' },
        });
    });

    it('should cancel rename on Escape key', () => {
        render(<InlineTrackName track={mockTrack} />);
        const name = screen.getByText('Test Track');
        fireEvent.doubleClick(name);
        const input = screen.getByLabelText('Rename track Test Track');
        fireEvent.change(input, { target: { value: 'New Name' } });
        fireEvent.keyDown(input, { key: 'Escape' });
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(screen.getByText('Test Track')).toBeInTheDocument();
    });

    it('should commit rename on blur', () => {
        render(<InlineTrackName track={mockTrack} />);
        const name = screen.getByText('Test Track');
        fireEvent.doubleClick(name);
        const input = screen.getByLabelText('Rename track Test Track');
        fireEvent.change(input, { target: { value: 'New Name' } });
        fireEvent.blur(input);
        expect(executeUserAppAction).toHaveBeenCalled();
    });

    it('should not rename if value is empty', () => {
        render(<InlineTrackName track={mockTrack} />);
        const name = screen.getByText('Test Track');
        fireEvent.doubleClick(name);
        const input = screen.getByLabelText('Rename track Test Track');
        fireEvent.change(input, { target: { value: '' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('commits rename with preventDefault and stopPropagation on Enter', () => {
        render(<InlineTrackName track={mockTrack} />);
        const name = screen.getByText('Test Track');
        fireEvent.doubleClick(name);
        const input = screen.getByLabelText('Rename track Test Track');
        fireEvent.change(input, { target: { value: 'New Name' } });
        const enterEvent = createEvent.keyDown(input, { key: 'Enter', cancelable: true });
        const preventDefaultSpy = vi.spyOn(enterEvent, 'preventDefault');
        const stopPropagationSpy = vi.spyOn(enterEvent, 'stopPropagation');
        fireEvent(input, enterEvent);

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'renameTrack',
            payload: { trackId: 'track1', name: 'New Name' },
        });
        expect(preventDefaultSpy).toHaveBeenCalledTimes(1);
        expect(stopPropagationSpy).toHaveBeenCalledTimes(1);
        expect(enterEvent.defaultPrevented).toBe(true);
    });

    it('cancels rename with preventDefault and stopPropagation on Escape', () => {
        render(<InlineTrackName track={mockTrack} />);
        const name = screen.getByText('Test Track');
        fireEvent.doubleClick(name);
        const input = screen.getByLabelText('Rename track Test Track');
        fireEvent.change(input, { target: { value: 'New Name' } });
        const escapeEvent = createEvent.keyDown(input, { key: 'Escape', cancelable: true });
        const preventDefaultSpy = vi.spyOn(escapeEvent, 'preventDefault');
        const stopPropagationSpy = vi.spyOn(escapeEvent, 'stopPropagation');
        fireEvent(input, escapeEvent);

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(preventDefaultSpy).toHaveBeenCalledTimes(1);
        expect(stopPropagationSpy).toHaveBeenCalledTimes(1);
        expect(escapeEvent.defaultPrevented).toBe(true);
        expect(screen.getByText('Test Track')).toBeInTheDocument();
    });

    const renderInRow = () =>
        render(
            <div role="row" tabIndex={-1}>
                <InlineTrackName track={mockTrack} />
                <button type="button">Elsewhere</button>
            </div>
        );

    it('returns focus to its row when Escape cancels the rename', () => {
        renderInRow();
        const row = screen.getByRole('row');
        fireEvent.doubleClick(screen.getByText('Test Track'));
        const input = screen.getByLabelText('Rename track Test Track');
        input.focus();
        fireEvent.change(input, { target: { value: 'New Name' } });

        fireEvent.keyDown(input, { key: 'Escape' });

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(row).toHaveFocus();
        expect(screen.getByText('Test Track')).toBeInTheDocument();
    });

    it('returns focus to its row when Enter commits the rename, once', () => {
        renderInRow();
        const row = screen.getByRole('row');
        fireEvent.doubleClick(screen.getByText('Test Track'));
        const input = screen.getByLabelText('Rename track Test Track');
        input.focus();
        fireEvent.change(input, { target: { value: 'New Name' } });

        fireEvent.keyDown(input, { key: 'Enter' });

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'renameTrack',
            payload: { trackId: 'track1', name: 'New Name' },
        });
        expect(row).toHaveFocus();
    });

    it('commits a blur to another control without stealing its focus', () => {
        renderInRow();
        const row = screen.getByRole('row');
        const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
        fireEvent.doubleClick(screen.getByText('Test Track'));
        const input = screen.getByLabelText('Rename track Test Track');
        input.focus();
        fireEvent.change(input, { target: { value: 'New Name' } });

        elsewhere.focus();

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'renameTrack',
            payload: { trackId: 'track1', name: 'New Name' },
        });
        expect(elsewhere).toHaveFocus();
        expect(row).not.toHaveFocus();
    });
});
