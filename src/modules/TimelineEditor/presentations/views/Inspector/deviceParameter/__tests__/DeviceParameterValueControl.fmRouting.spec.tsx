import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { getPluginById } from '#/modules/Arrangement/useCases';

import { DeviceParameterValueControl } from '../DeviceParameterValueControl';

describe('FM routing choice control', () => {
    it('shows the routing in force for a fractional stored value and commits the selected index', () => {
        const param = getPluginById('faust-fm-synth')?.parameters.find((parameter) => parameter.id === 'algorithm');
        if (!param) {
            throw new Error('FM Synth must declare its algorithm');
        }
        const commit = vi.fn();
        const device = {
            id: 'fm',
            name: 'FM Synth',
            type: 'faust-fm-synth',
            bypassed: false,
            parameterValues: { algorithm: 1.75 },
        };
        const ignore = vi.fn();

        render(
            <DeviceParameterValueControl
                param={param}
                device={device}
                trackId="track"
                value={1.75}
                gestureOwner={undefined}
                startGesture={() => 1}
                isGestureCurrent={() => true}
                handleKnobChange={ignore}
                commitParameterValue={commit}
                dropTarget={{
                    displayedModulations: [],
                    handleDragEnter: ignore,
                    handleDragOver: ignore,
                    handleDragLeave: ignore,
                    handleDrop: ignore,
                }}
            />
        );

        const select = screen.getByRole('combobox', { name: 'Algorithm' });
        expect(select).toHaveValue('1');
        expect(select).toHaveAttribute('title', 'Parallel modulators (4+3→2→1)');
        fireEvent.change(select, { target: { value: '3' } });
        expect(commit).toHaveBeenCalledWith(3);
        expect(device.parameterValues.algorithm).toBe(1.75);
    });
});
