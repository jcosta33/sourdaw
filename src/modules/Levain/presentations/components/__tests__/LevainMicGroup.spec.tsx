import { type ReactElement, useState } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { createDefaultPatch, type MicPositionState } from '../../../models/LevainPatch';
import { LevainMicGroup } from '../LevainMicGroup';

function loadedMic(type: MicPositionState['type'], name: string): MicPositionState {
    return { ...createDefaultPatch('violin-1').micPositions[0]!, type, name, volume: 0.5, enabled: true };
}

type GroupProps = Parameters<typeof LevainMicGroup>[0];

function group(overrides: Partial<GroupProps> = {}): ReactElement {
    return (
        <LevainMicGroup
            deviceId="levain-1"
            positions={[loadedMic('close', 'Close'), loadedMic('room', 'Room')]}
            selectedIndex={null}
            loading={false}
            onSelectMic={vi.fn()}
            onSendMicParam={vi.fn()}
            onUpdateMicPosition={vi.fn()}
            {...overrides}
        >
            {null}
        </LevainMicGroup>
    );
}

/** One mic whose changes come back as its props, as they do from the store. */
function StoredMic({ stored, onSendMicParam }: { stored: MicPositionState; onSendMicParam: () => void }): ReactElement {
    const [mic, setMic] = useState(stored);
    return group({
        positions: [mic],
        onSendMicParam,
        onUpdateMicPosition: (_index, updates) => setMic((current) => ({ ...current, ...updates })),
    });
}

describe('LevainMicGroup', () => {
    it('sets the first loaded mic when the picked slot holds none', () => {
        const onSendMicParam = vi.fn();
        render(
            group({
                positions: [null, loadedMic('room', 'Room'), loadedMic('close', 'Close')],
                selectedIndex: 0,
                onSendMicParam,
            })
        );

        expect(screen.queryByText('No microphones available.')).not.toBeInTheDocument();
        expect(screen.getByRole('combobox', { name: 'Selected mic' })).toHaveValue('1');

        fireEvent.keyDown(screen.getByRole('slider', { name: 'Room level' }), { key: 'End' });
        expect(onSendMicParam).toHaveBeenCalledExactlyOnceWith(1, 'volume', 1);
    });

    it('lists two mics of one type as two mics', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});

        render(group({ positions: [loadedMic('close', 'Close'), loadedMic('close', 'Close ribbon')] }));

        expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Close', 'Close ribbon']);
        expect(error).not.toHaveBeenCalled();
        error.mockRestore();
    });

    it('brings a mic back at its stored level when it is switched on again', () => {
        const onSendMicParam = vi.fn();
        const stored = { ...loadedMic('close', 'Close'), volume: 0.3, enabled: false };
        render(<StoredMic stored={stored} onSendMicParam={onSendMicParam} />);
        const level = screen.getByRole('slider', { name: 'Close level' });
        const dial = level.querySelector('[style*="conic-gradient"]');
        const panDial = screen.getByRole('slider', { name: 'Close pan' }).querySelector('[style*="conic-gradient"]');
        expect(level).toHaveAttribute('aria-valuenow', '0.3');
        expect(dial).toHaveClass('opacity-45');
        expect(panDial).toHaveClass('opacity-45');

        fireEvent.click(screen.getByRole('button', { name: 'Close mic' }));

        expect(level).toHaveAttribute('aria-valuenow', '0.3');
        expect(dial).not.toHaveClass('opacity-45');
        expect(panDial).not.toHaveClass('opacity-45');
        expect(onSendMicParam).toHaveBeenCalledExactlyOnceWith(0, 'enabled', 1);
    });

    it('switches the shown mic with the On key beside the heading', () => {
        const onSendMicParam = vi.fn();
        const onUpdateMicPosition = vi.fn();
        render(group({ selectedIndex: 1, onSendMicParam, onUpdateMicPosition }));

        fireEvent.click(screen.getByRole('button', { name: 'Room mic on' }));

        expect(onUpdateMicPosition).toHaveBeenCalledExactlyOnceWith(1, { enabled: false });
        expect(onSendMicParam).toHaveBeenCalledExactlyOnceWith(1, 'enabled', 0);
    });

    it('settles a drag on the mic it started on when the shown mic changes', () => {
        const onSendMicParam = vi.fn();
        const { rerender } = render(group({ selectedIndex: 0, onSendMicParam }));
        const close = screen.getByRole('slider', { name: 'Close level' });
        Object.defineProperties(close, {
            setPointerCapture: { value: vi.fn() },
            releasePointerCapture: { value: vi.fn() },
        });
        fireEvent.pointerDown(close, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(close, { pointerId: 1, clientY: 70 });

        rerender(group({ selectedIndex: 1, onSendMicParam }));
        fireEvent.pointerMove(screen.getByRole('slider', { name: 'Room level' }), { pointerId: 1, clientY: 40 });

        // The drag's sample and its settling write, both to the first mic.
        const dragged = [0, 'volume', expect.closeTo(53 / 76, 10)];
        expect(onSendMicParam.mock.calls).toEqual([dragged, dragged]);
    });
});
