import { type ComponentProps } from 'react';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';

import {
    registerToasterDevice,
    resetToasterDeviceLifecycleState,
    setStepVelocity,
    toasterStore,
    toggleStep,
    type ToasterState,
} from '../../../stores/toasterStore';
import { type PadGrid } from '../../components/PadGrid';
import { type ToasterPad } from '../../components/ToasterPad';
import { type useToasterPanel } from '../toaster/useToasterPanel';
import { ToasterPanel } from '../ToasterPanel';

const renders = vi.hoisted(() => ({ panel: 0, grid: 0, pad: 0 }));

vi.mock('../../components/PadGrid', async (importOriginal) => {
    const actual = await importOriginal<{ PadGrid: typeof PadGrid }>();
    return {
        ...actual,
        PadGrid: (props: ComponentProps<typeof PadGrid>) => {
            renders.grid += 1;
            return <actual.PadGrid {...props} />;
        },
    };
});

vi.mock('../../components/ToasterPad', async (importOriginal) => {
    const actual = await importOriginal<{ ToasterPad: typeof ToasterPad }>();
    return {
        ...actual,
        ToasterPad: (props: ComponentProps<typeof ToasterPad>) => {
            renders.pad += 1;
            return <actual.ToasterPad {...props} />;
        },
    };
});

vi.mock('../toaster/useToasterPanel', async (importOriginal) => {
    const actual = await importOriginal<{ useToasterPanel: typeof useToasterPanel }>();
    return {
        ...actual,
        useToasterPanel: (deviceId: string) => {
            renders.panel += 1;
            return actual.useToasterPanel(deviceId);
        },
    };
});

const DEVICE_ID = 'toaster-pad-playhead';
/** The answer the suite's setup gives, put back after a case that changes it. */
const defaultMatchMedia = vi.mocked(window.matchMedia).getMockImplementation();

const lit: string[] = [];
/** The opacity each light started at. */
const peaks: number[] = [];

function writeRecord(changes: Partial<ToasterState>): void {
    const instances = toasterStore.value ?? {};
    const record = instances[DEVICE_ID];
    if (!record) {
        throw new Error('The device must be registered');
    }
    toasterStore.set({ ...instances, [DEVICE_ID]: { ...record, ...changes } });
}

function playTo(currentStep: number): string[] {
    lit.length = 0;
    peaks.length = 0;
    act(() => writeRecord({ isPlaying: true, currentStep }));
    return [...lit];
}

function renderPanel(): void {
    registerToasterDevice(DEVICE_ID);
    toggleStep(DEVICE_ID, 0, 1);
    toggleStep(DEVICE_ID, 2, 2);
    toggleStep(DEVICE_ID, 3, 2);
    render(<ToasterPanel deviceId={DEVICE_ID} />);
}

function reset(): void {
    toasterStore.set({});
    resetToasterDeviceLifecycleState();
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
}

describe('the pads while a pattern plays', () => {
    beforeEach(() => {
        reset();
        lit.length = 0;
        Object.defineProperty(HTMLElement.prototype, 'animate', {
            configurable: true,
            value: function animate(this: HTMLElement, keyframes: Keyframe[]) {
                const pad = this.getAttribute('data-pad-light');
                if (pad !== null) {
                    lit.push(pad);
                    peaks.push(Number(keyframes[0]?.opacity));
                }
                return { cancel: vi.fn() };
            },
        });
    });

    afterEach(() => {
        cleanup();
        reset();
        Reflect.deleteProperty(HTMLElement.prototype, 'animate');
        vi.mocked(window.matchMedia).mockReset();
        if (defaultMatchMedia) {
            vi.mocked(window.matchMedia).mockImplementation(defaultMatchMedia);
        }
    });

    it('light on the steps that sound them without the panel, the grid or a pad rendering', () => {
        renderPanel();
        act(() => writeRecord({ isPlaying: true, currentStep: 0 }));
        const before = structuredClone(renders);

        expect(playTo(1)).toEqual(['0']);
        expect(playTo(2)).toEqual(['2', '3']);
        expect(playTo(3)).toEqual([]);
        expect(renders).toEqual(before);

        // The counters do count: choosing a pad renders all three.
        fireEvent.click(screen.getByTestId('toaster-pad-4'));
        expect(renders.panel).toBeGreaterThan(before.panel);
        expect(renders.grid).toBeGreaterThan(before.grid);
        expect(renders.pad).toBeGreaterThan(before.pad);
    });

    it("peak at their own step's velocity", () => {
        renderPanel();
        act(() => {
            setStepVelocity(DEVICE_ID, 2, 2, 0.25);
            setStepVelocity(DEVICE_ID, 3, 2, 1);
        });

        expect(playTo(2)).toEqual(['2', '3']);
        // A quarter of full velocity is note 32 of 127, above the 0.08 the element rests at.
        expect(peaks[0]).toBeCloseTo(0.08 + 0.92 * (32 / 127));
        expect(peaks[1]).toBeCloseTo(1);
    });

    it('start no light while the pattern is stopped', () => {
        renderPanel();

        act(() => writeRecord({ currentStep: 1 }));

        expect(lit).toEqual([]);
    });

    it('start no light when reduced motion is asked for', () => {
        const answer = window.matchMedia('(prefers-reduced-motion: reduce)');
        vi.mocked(window.matchMedia).mockImplementation((media) => ({ ...answer, media, matches: true }));
        renderPanel();

        expect(playTo(1)).toEqual([]);
    });

    it('start no light from the pattern in 16 Levels, where they are not the pattern’s pads', () => {
        renderPanel();
        fireEvent.click(screen.getByRole('button', { name: '16 Levels mode' }));

        expect(playTo(1)).toEqual([]);
    });
});
