import { render, screen } from '@testing-library/react';
import { beforeEach, describe, it, expect, vi, beforeAll } from 'vitest';

import type { DeviceParameterView } from '../../../../../models/PluginDescriptorViewTypes';
import type { Device } from '../../../../../models/TrackViewTypes';
import type { DeviceLayoutProps } from '../../deviceLayoutRegistry';

// Mock external dependencies
const { mockRegisterDeviceLayout } = vi.hoisted(() => ({
    mockRegisterDeviceLayout: vi.fn(),
}));
vi.mock('../../deviceLayoutRegistry', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../deviceLayoutRegistry')>();
    return {
        ...actual,
        registerDeviceLayout: (...args: unknown[]) => mockRegisterDeviceLayout(...args),
    };
});

const mockEQCurve = vi.fn((_props: unknown) => <div data-testid="eq-curve" />);
vi.mock('#/components/daw/visualizers/EQCurve', () => ({
    EQCurve: (props: unknown) => mockEQCurve(props),
}));

const mockUseElementWidth = vi.hoisted(() => vi.fn((_ref: unknown, fallback: number) => fallback));
vi.mock('../../../../hooks/useElementWidth', () => ({
    useElementWidth: (ref: unknown, fallback: number) => mockUseElementWidth(ref, fallback),
}));

const mockGroupGesture = vi.hoisted(() => ({
    previews: {} as Record<string, number>,
    gestureOwner: undefined as number | undefined,
    startGesture: vi.fn(() => 1),
    isGestureCurrent: vi.fn((_token: number) => true),
    change: vi.fn(),
    settleGesture: vi.fn(),
    cancel: vi.fn(),
}));
vi.mock('../../../../hooks/useDeviceParameterGroupGesture', () => ({
    useDeviceParameterGroupGesture: () => mockGroupGesture,
}));

vi.mock('../../../../components/Inspector/SurfaceCard', () => ({
    SurfaceCard: ({ children }: { children: React.ReactNode }) => <div data-testid="surface-card">{children}</div>,
}));

vi.mock('../../DeviceParameterControl', () => ({
    DeviceParameterControl: ({ param }: { param: { id: string } }) => <div data-testid="param-control">{param.id}</div>,
}));

const PARAM_IDS = [
    'eq-low-gain',
    'eq-low-freq',
    'eq-low-q',
    'eq-mid-gain',
    'eq-mid-freq',
    'eq-mid-q',
    'eq-high-gain',
    'eq-high-freq',
    'eq-high-q',
];

const makeParam = (id: string): DeviceParameterView => ({
    id,
    deviceId: 'device-1',
    name: id,
    type: 'float',
    value: 0,
    defaultValue: 0,
    minValue: 0,
    maxValue: 1,
    unit: '',
    automatable: true,
    hasAutomation: false,
});

const makeDevice = (overrides: Partial<Device> = {}): Device => ({
    id: 'device-1',
    name: 'EQ',
    type: 'builtin-eq',
    bypassed: false,
    parameterValues: {},
    ...overrides,
});

describe('EQLayout', () => {
    let Layout: React.ComponentType<DeviceLayoutProps>;

    beforeEach(() => {
        mockGroupGesture.previews = {};
        mockGroupGesture.startGesture.mockClear();
        mockGroupGesture.isGestureCurrent.mockClear();
        mockGroupGesture.change.mockClear();
        mockGroupGesture.settleGesture.mockClear();
        mockGroupGesture.cancel.mockClear();
        mockEQCurve.mockClear();
        mockUseElementWidth.mockClear();
    });

    beforeAll(async () => {
        await import('../EQLayout');
        const firstCall = mockRegisterDeviceLayout.mock.calls[0];
        if (!firstCall) {
            throw new Error('expected registerDeviceLayout to have been called');
        }
        Layout = firstCall[1] as React.ComponentType<DeviceLayoutProps>;
    });

    it('registers the layout for builtin-eq', () => {
        expect(mockRegisterDeviceLayout).toHaveBeenCalledWith('builtin-eq', expect.any(Function));
    });

    it('buckets low/mid/high band parameters into gain+freq pairs followed by a Q control, in order', () => {
        render(<Layout device={makeDevice()} trackId="track-1" parameters={PARAM_IDS.map(makeParam)} />);

        const ids = screen.getAllByTestId('param-control').map((el) => el.textContent);
        expect(ids).toEqual(PARAM_IDS);
    });

    it('feeds EQCurve the live band values, defaulting anything unset', () => {
        const device = makeDevice({
            parameterValues: { 'eq-low-gain': 3, 'eq-mid-freq': 1200, 'eq-high-q': 2 },
        });
        render(<Layout device={device} trackId="track-1" parameters={PARAM_IDS.map(makeParam)} />);

        expect(mockEQCurve).toHaveBeenCalledWith(
            expect.objectContaining({
                lowGain: 3,
                lowFreq: 100,
                lowQ: 1,
                midGain: 0,
                midFreq: 1200,
                midQ: 1,
                highGain: 0,
                highFreq: 8000,
                highQ: 2,
            })
        );
    });

    it('draws the curve at the measured container width instead of a fixed 240px', () => {
        mockUseElementWidth.mockReturnValueOnce(172);
        render(<Layout device={makeDevice()} trackId="track-1" parameters={PARAM_IDS.map(makeParam)} />);

        expect(mockEQCurve).toHaveBeenCalledWith(expect.objectContaining({ width: 172, height: 100 }));
    });

    it('stacks the gain and frequency cards of a band until the container fits two', () => {
        render(<Layout device={makeDevice()} trackId="track-1" parameters={PARAM_IDS.map(makeParam)} />);

        const gain = screen.getByText('eq-low-gain');
        const grid = gain.closest('.grid');
        expect(grid).toHaveClass('grid-cols-1', '@sm:grid-cols-2');
        expect(grid).toContainElement(screen.getByText('eq-low-freq'));
    });

    it('feeds EQCurve the gesture previews over the device values', () => {
        mockGroupGesture.previews = { 'eq-mid-gain': -7, 'eq-mid-freq': 640 };
        const device = makeDevice({ parameterValues: { 'eq-mid-gain': 3, 'eq-mid-freq': 2000 } });
        render(<Layout device={device} trackId="track-1" parameters={PARAM_IDS.map(makeParam)} />);

        expect(mockEQCurve).toHaveBeenCalledWith(expect.objectContaining({ midGain: -7, midFreq: 640 }));
    });

    it('routes the EQCurve gesture through the grouped parameter gesture', () => {
        const device = makeDevice({ id: 'device-9' });
        render(<Layout device={device} trackId="track-1" parameters={PARAM_IDS.map(makeParam)} />);

        const { onParamChange, onGestureStart, isGestureCurrent, onGestureCommit, onGestureCancel } =
            mockEQCurve.mock.calls.at(-1)![0] as {
                onParamChange: (id: string, value: number) => void;
                onGestureStart: () => number;
                isGestureCurrent: (token: number) => boolean;
                onGestureCommit: () => void;
                onGestureCancel: () => void;
            };
        expect(onGestureStart()).toBe(1);
        expect(mockGroupGesture.startGesture).toHaveBeenCalled();
        expect(isGestureCurrent(1)).toBe(true);
        expect(mockGroupGesture.isGestureCurrent).toHaveBeenCalledWith(1);

        onParamChange('eq-mid-gain', -4);
        expect(mockGroupGesture.change).toHaveBeenCalledWith('eq-mid-gain', -4);

        onGestureCommit();
        expect(mockGroupGesture.settleGesture).toHaveBeenCalled();
        onGestureCancel();
        expect(mockGroupGesture.cancel).toHaveBeenCalled();
    });
});
