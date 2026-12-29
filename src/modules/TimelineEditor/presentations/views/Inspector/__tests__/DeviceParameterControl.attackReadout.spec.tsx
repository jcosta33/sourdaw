import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { getPluginById } from '#/modules/Arrangement/useCases';

import { DeviceParameterControl } from '../DeviceParameterControl';

import type { Device } from '../../../../models/TrackViewTypes';

vi.mock('#/infra/store/useStore', () => ({
    useStore: (_store: unknown, defaultState: unknown) => defaultState,
}));
vi.mock('#/infra/store/useStoreSelector', () => ({
    useStoreSelector: (_store: unknown, selector: (state: unknown) => unknown) => selector(null),
}));
vi.mock('../deviceParameter/useDeviceParameterDropTarget', () => ({
    useDeviceParameterDropTarget: () => ({ displayedModulations: [] }),
}));
vi.mock('../deviceParameter/useDeviceParameterModulation', () => ({
    useDeviceParameterModulation: () => ({}),
}));
vi.mock('../../../hooks/useDeviceParameterGesture', async () => {
    const { useState } = await import('react');
    return {
        useDeviceParameterGesture: ({ param }: { param: { value: number } }) => {
            const [value, setValue] = useState(param.value);
            return {
                value,
                gestureOwner: 'test',
                startGesture: () => 'test',
                isGestureCurrent: () => true,
                change: setValue,
            };
        },
    };
});

describe('Attack readout', () => {
    it.each(['faust-1176-compressor', 'faust-noise-gate'])(
        'shows the positive minimum and keyboard increment for %s',
        (deviceType) => {
            const param = getPluginById(deviceType)?.parameters.find((candidate) => candidate.id === 'attack');
            if (!param) {
                throw new Error(`Missing ${deviceType}/attack`);
            }
            const device: Device = {
                id: 'device-1',
                name: deviceType,
                type: deviceType,
                bypassed: false,
                parameterValues: {},
            };
            render(<DeviceParameterControl param={param} device={device} trackId="track-1" />);

            const knob = screen.getByRole('slider', { name: 'Attack' });
            fireEvent.keyDown(knob, { key: 'Home' });
            expect(screen.getByText('0.10000 ms')).toBeInTheDocument();

            fireEvent.keyDown(knob, { key: 'ArrowUp' });
            expect(screen.getByText('0.10069 ms')).toBeInTheDocument();

            fireEvent.keyDown(knob, { key: 'ArrowUp' });
            expect(screen.getByText('0.10139 ms')).toBeInTheDocument();

            fireEvent.keyDown(knob, { key: 'Home' });
            fireEvent.keyDown(knob, { key: 'ArrowUp', shiftKey: true });
            expect(screen.getByText('0.10007 ms')).toBeInTheDocument();

            fireEvent.keyDown(knob, { key: 'ArrowUp', shiftKey: true });
            expect(screen.getByText('0.10014 ms')).toBeInTheDocument();

            fireEvent.keyDown(knob, { key: 'End' });
            expect(screen.getByText('100.00000 ms')).toBeInTheDocument();
        }
    );

    it('keeps the Noise Gate Hold readout in seconds', () => {
        const param = getPluginById('faust-noise-gate')?.parameters.find((candidate) => candidate.id === 'hold');
        if (!param) {
            throw new Error('Missing faust-noise-gate/hold');
        }
        const device: Device = {
            id: 'device-1',
            name: 'Noise Gate',
            type: 'faust-noise-gate',
            bypassed: false,
            parameterValues: {},
        };
        render(<DeviceParameterControl param={param} device={device} trackId="track-1" />);

        const knob = screen.getByRole('slider', { name: 'Hold' });
        fireEvent.keyDown(knob, { key: 'Home' });
        expect(screen.getByText('0.000 s')).toBeInTheDocument();
        fireEvent.keyDown(knob, { key: 'End' });
        expect(screen.getByText('0.500 s')).toBeInTheDocument();
    });
});
