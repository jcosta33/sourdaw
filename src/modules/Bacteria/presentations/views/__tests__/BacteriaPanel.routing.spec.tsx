import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH, type BacteriaPatch } from '../../../models/BacteriaPatch';
import { bacteriaStore, type BacteriaState } from '../../../stores/bacteriaStore';
import { BacteriaPanel } from '../BacteriaPanel';

/**
 * Which write a knob's change reaches: a band knob writes its own band's saved
 * value and never a device-wide one, and a device-wide knob never writes a band.
 */

const setBacteriaParamWithAudio = vi.fn();
const setBacteriaBandParamWithAudio = vi.fn();
const changeControlValue = vi.fn<(deviceId: string, id: string, value: number) => void>();

vi.mock('../../../useCases/bacteriaParamBridge/setBacteriaParamWithAudio', () => ({
    setBacteriaParamWithAudio: (...args: unknown[]) => setBacteriaParamWithAudio(...args),
}));
vi.mock('../../../useCases/bacteriaParamBridge/setBacteriaBandParamWithAudio', () => ({
    setBacteriaBandParamWithAudio: (...args: unknown[]) => setBacteriaBandParamWithAudio(...args),
}));
vi.mock('../../../useCases/bacteriaParamBridge/createBacteriaParameterControl', () => ({
    createBacteriaParameterControl: (deviceId: string, { id }: { id: string }) => ({
        connect: () => () => undefined,
        gestureAuthority: { acquire: () => 1, isCurrent: () => true },
        change: (value: number) => changeControlValue(deviceId, id, value),
        cancel: () => undefined,
    }),
}));

// Mock RotaryKnob: render a button that fires the knob's onChange with a
// sentinel value when clicked.
const SENTINEL_VALUE = 0.4242;
vi.mock('#/components/daw/RotaryKnob', () => ({
    RotaryKnob: ({ onChange }: { onChange: (v: number) => void }) => (
        <button type="button" data-knob onClick={() => onChange(SENTINEL_VALUE)}>
            knob
        </button>
    ),
}));

// The panel reads two stores (bacteria instances and the project track state
// its hydration follows). Honour each call's own store default, and drive the
// bacteria instance through the real store — the panel falls back to
// `getBacteriaState(deviceId)`, which reads it directly.
vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((_store: unknown, defaultValue: unknown) => defaultValue),
}));

function makeState(overrides: Partial<BacteriaState>): BacteriaState {
    const patch: BacteriaPatch = { ...DEFAULT_PATCH, bands: DEFAULT_PATCH.bands.map((b) => ({ ...b })) };
    return {
        patch,
        inputDb: -100,
        outputDb: -100,
        bandLevels: [0, 0, 0, 0, 0, 0],
        latency: 0,
        activeBand: 0,
        uiLevel: 1,
        activeModule: 'distortion',
        ...overrides,
    };
}

/** Click the knob drawn beside a printed name, among the names that `isKnobName` picks out. */
function clickKnobByLabel(label: string, isKnobName: (node: HTMLElement) => boolean): void {
    const labelNodes = screen.getAllByText(label).filter(isKnobName);
    expect(labelNodes).toHaveLength(1);
    const knob = labelNodes[0]?.parentElement?.querySelector('[data-knob]');
    expect(knob).not.toBeNull();
    fireEvent.click(knob as HTMLElement);
}

// The routing graph draws some of the same words as SVG text, whose `className` is not a string.
const isStripKnobName = (node: HTMLElement): boolean => Boolean(node.getAttribute('class')?.includes('leading-none'));
const isDeviceKnobName = (node: HTMLElement): boolean => node.parentElement?.dataset.slot === 'device-knob';

describe('BacteriaPanel knob write routing', () => {
    beforeEach(() => {
        setBacteriaParamWithAudio.mockClear();
        setBacteriaBandParamWithAudio.mockClear();
        changeControlValue.mockClear();
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    it('routes a global knob (Output) to the global write and never a band write', () => {
        bacteriaStore.set({ 'dev-1': makeState({ uiLevel: 1 }) });
        render(<BacteriaPanel deviceId="dev-1" />);

        clickKnobByLabel('Output', isStripKnobName);

        expect(setBacteriaParamWithAudio).toHaveBeenCalledWith('dev-1', 'outputGain', SENTINEL_VALUE);
        expect(setBacteriaBandParamWithAudio).not.toHaveBeenCalled();
        expect(changeControlValue).not.toHaveBeenCalled();
    });

    it.each([0, 2])('routes band %i’s Drive knob to that band’s value and never a global write', (activeBand) => {
        bacteriaStore.set({ 'dev-1': makeState({ activeBand, activeModule: 'distortion' }) });
        render(<BacteriaPanel deviceId="dev-1" />);

        clickKnobByLabel('Drive', isDeviceKnobName);

        expect(changeControlValue.mock.calls).toEqual([['dev-1', `band${activeBand}_drive`, SENTINEL_VALUE]]);
        expect(setBacteriaParamWithAudio).not.toHaveBeenCalled();
    });
});
