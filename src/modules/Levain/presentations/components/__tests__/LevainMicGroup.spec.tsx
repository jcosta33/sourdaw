import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { createDefaultPatch, type MicPositionState } from '../../../models/LevainPatch';
import { LevainMicGroup } from '../LevainMicGroup';

function loadedMic(type: MicPositionState['type'], name: string): MicPositionState {
    return { ...createDefaultPatch('violin-1').micPositions[0]!, type, name, volume: 0.5, enabled: true };
}

describe('LevainMicGroup', () => {
    it('sets the first loaded mic when the picked slot holds none', () => {
        const onSendMicParam = vi.fn();
        render(
            <LevainMicGroup
                deviceId="levain-1"
                positions={[null, loadedMic('room', 'Room'), loadedMic('close', 'Close')]}
                selectedIndex={0}
                loading={false}
                onSelectMic={vi.fn()}
                onSendMicParam={onSendMicParam}
                onUpdateMicPosition={vi.fn()}
            >
                {null}
            </LevainMicGroup>
        );

        expect(screen.queryByText('No microphones available.')).not.toBeInTheDocument();
        expect(screen.getByRole('combobox', { name: 'Selected mic' })).toHaveValue('1');

        fireEvent.keyDown(screen.getByRole('slider', { name: 'Room level' }), { key: 'End' });
        expect(onSendMicParam).toHaveBeenCalledExactlyOnceWith(1, 'volume', 1);
    });
});
