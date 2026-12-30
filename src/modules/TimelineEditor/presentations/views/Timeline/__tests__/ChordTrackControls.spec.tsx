import { createRef, type ReactElement } from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChordTrackControls, ChordTrackStatus } from '../chordTrack/ChordTrackControls';

const controls = (
    eventCount: number,
    enabled = false,
    onToggleEnabled: () => void = vi.fn(),
    showAddMenu = false
): ReactElement => (
    <ChordTrackControls
        enabled={enabled}
        eventCount={eventCount}
        pending={false}
        showAddMenu={showAddMenu}
        useFlats={false}
        addRef={createRef<HTMLDivElement>()}
        pickerOpenerRef={createRef<HTMLElement>()}
        onToggleEnabled={onToggleEnabled}
        onOpenAddMenu={vi.fn()}
        onCloseAddMenu={vi.fn()}
        onQuickAdd={vi.fn()}
        onClear={vi.fn()}
    />
);

function getOptionsKey(enabled: boolean): HTMLElement {
    const name = enabled ? 'Chord track options: harmonic following is on' : 'Chord track options';
    return screen.getByRole('button', { name });
}

function openOptions(enabled = false): void {
    fireEvent.keyDown(getOptionsKey(enabled), { key: 'Enter' });
}

describe('ChordTrackControls', () => {
    it('stays out of the lane flow with the same child count with 0 and 1 chords', () => {
        const empty = render(controls(0)).container.firstElementChild!;
        const filled = render(controls(1)).container.firstElementChild!;

        expect(empty.children).toHaveLength(filled.children.length);
        expect(empty).toHaveClass('absolute');
        expect(filled).toHaveClass('absolute');
    });

    it.each([true, false])('shows the harmonic following check item as %s', (enabled) => {
        render(controls(0, enabled));
        openOptions(enabled);

        expect(screen.getByRole('menuitemcheckbox', { name: 'Harmonic Following' })).toHaveAttribute(
            'aria-checked',
            String(enabled)
        );
    });

    it('starts the plain option labels at the same x as the check item label', () => {
        render(controls(1));
        openOptions();

        const items = [screen.getByRole('menuitemcheckbox'), ...screen.getAllByRole('menuitem')];
        expect(items).toHaveLength(3);
        for (const item of items) {
            expect(item).toHaveClass('pl-[26px]');
        }
    });

    it.each([true, false])('draws the key as idle, with no lamp line, while harmonic following is %s', (enabled) => {
        render(controls(0, enabled));

        expect(getOptionsKey(enabled)).toHaveClass('bg-timeline-chord-chip');
        expect(getOptionsKey(enabled)).not.toHaveClass('daw-key-on');
        expect(getOptionsKey(enabled)).not.toHaveClass('daw-lamp-line');
    });

    it.each([
        ['draws the following dot while following is on and the picker is closed', true, false, 1],
        ['draws no following dot while following is off', false, false, 0],
        ['draws no following dot while the picker keeps the key shown', true, true, 0],
    ])('%s', (_name, enabled, showAddMenu, dots) => {
        const { container } = render(controls(0, enabled, vi.fn(), showAddMenu));

        expect(container.querySelectorAll('span.rounded-full[aria-hidden="true"]')).toHaveLength(dots);
    });

    it('keeps the focus out of an open picker when the options menu closes by Escape', async () => {
        render(controls(0, false, vi.fn(), true));
        openOptions();

        fireEvent.keyDown(screen.getByRole('menu', { name: 'Chord track options' }), { key: 'Escape' });

        await waitFor(() => expect(getOptionsKey(false)).toHaveFocus());
    });

    it('runs the toggle from the harmonic following check item', () => {
        const onToggleEnabled = vi.fn();
        render(controls(0, false, onToggleEnabled));
        openOptions();

        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Harmonic Following' }));

        expect(onToggleEnabled).toHaveBeenCalledOnce();
    });
});

const status = (
    actionStatus: string | null,
    { pending = false, actionError = null }: { pending?: boolean; actionError?: string | null } = {}
): ReactElement => <ChordTrackStatus pending={pending} actionStatus={actionStatus} actionError={actionError} />;

const passTime = (ms: number): void => {
    act(() => {
        vi.advanceTimersByTime(ms);
    });
};

describe('ChordTrackStatus', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('takes no press, so the chords beneath keep theirs', () => {
        render(status('Removed C chord at beat 0.', { actionError: 'Chord change failed. Try again.' }));

        expect(screen.getByRole('status')).toHaveClass('pointer-events-none');
        expect(screen.getByRole('alert')).toHaveClass('pointer-events-none');
    });

    it('drops a finished action’s text after four seconds and keeps the region', () => {
        render(status('Removed C chord at beat 0.'));
        const region = screen.getByRole('status');

        passTime(3999);
        expect(region).toHaveTextContent('Removed C chord at beat 0.');
        passTime(1);

        expect(screen.getByRole('status')).toBe(region);
        expect(region).toHaveTextContent('');
    });

    it('starts the time again for a new text, and for the same text said again', () => {
        const view = render(status('Removed C chord at beat 0.'));

        passTime(3000);
        view.rerender(status('Moved C chord to beat 1.'));
        passTime(3000);
        expect(screen.getByRole('status')).toHaveTextContent('Moved C chord to beat 1.');
        passTime(1000);
        view.rerender(status(null));
        view.rerender(status('Moved C chord to beat 1.'));

        expect(screen.getByRole('status')).toHaveTextContent('Moved C chord to beat 1.');
    });

    it('keeps the applying text and the alert', () => {
        render(status(null, { pending: true, actionError: 'Chord change failed. Try again.' }));

        passTime(10_000);

        expect(screen.getByRole('status')).toHaveTextContent('Applying chord change…');
        expect(screen.getByRole('alert')).toHaveTextContent('Chord change failed. Try again.');
    });

    it('leaves no timer behind when it goes', () => {
        const view = render(status('Removed C chord at beat 0.'));

        view.unmount();

        expect(vi.getTimerCount()).toBe(0);
    });
});
