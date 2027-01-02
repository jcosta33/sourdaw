import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { updateDeviceParam } from '#/modules/AudioEngine/useCases';
import { isDesktopRuntime } from '#/utils/desktopRuntime';

// The real telemetry → display path: the real tuner store, the real
// useStoreSelector subscription, the real setDisplayMode use case, and the real
// TunerPanel. Only the cross-module doors and runtime probe are faked — the
// Arrangement barrel (write-target resolution + a stand-in trackStore for the
// reference knob), the AudioEngine engine-write door (updateDeviceParam, which
// in the live app posts the worklet param message), and desktopRuntime. Pushing
// frames through updateTunerTelemetry stands in for the worklet message
// boundary exactly where the runtime sink hands telemetry over in production.

const { resolveEligibleDeviceWriteTarget } = vi.hoisted(() => ({
    resolveEligibleDeviceWriteTarget:
        vi.fn<(deviceId: string) => { status: 'eligible'; trackId: string; deviceId: string }>(),
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    const { createStore } = await import('#/infra/store/createStore');
    return {
        ...actual,
        trackStore: createStore<{ tracks: [] }>({ initialData: { tracks: [] } }),
        resolveEligibleClipWriteTarget: vi.fn<
            typeof import('#/modules/Arrangement/stores').resolveEligibleClipWriteTarget
        >(() => ({ status: 'missing' })),
        resolveEligibleDeviceWriteTarget,
    };
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        startFaustNote: vi.fn(),
        updateDeviceParam: vi.fn(),
        importScoringTuning: vi.fn(),
    };
});

vi.mock('#/utils/desktopRuntime', () => ({ isDesktopRuntime: vi.fn(() => false) }));

import { tunerStore, updateTunerTelemetry } from '../../../stores/tunerStore';
import { buildPolyRingGeometry } from '../../components/polyDisplayModel';
import { rayPath } from '../../components/scoringDialParts';
import { TunerPanel } from '../TunerPanel';

const DEVICE_ID = 'device-poly';
// A rendered string readout: sign, one decimal, no unit suffix. Anchored so
// the guide card's "±2 ct" and hub "+0.8 ct" cannot masquerade as string rows.
const CENTS_READOUT = /^[+\u2212]\d+\.\d$/;

/** Six sounding strings, all in tune — the "strummed all open strings" frame. */
function allOpenStrings(): Parameters<typeof updateTunerTelemetry>[1] {
    return {
        polyStrings: [0, 1, 2, 3, 4, 5].map((i) => ({ active: true, cents: 0, confidence: 0.9 - i * 0.05 })),
    };
}

describe('TunerPanel Poly display — engine telemetry to string rings', () => {
    let polyDisplay: HTMLElement;

    beforeEach(() => {
        vi.mocked(updateDeviceParam).mockClear();
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        resolveEligibleDeviceWriteTarget.mockReset();
        resolveEligibleDeviceWriteTarget.mockImplementation((deviceId: string) => ({
            status: 'eligible',
            trackId: 'track-1',
            deviceId,
        }));
        tunerStore.set({});
    });

    function selectPolyMode(): void {
        render(<TunerPanel deviceId={DEVICE_ID} />);
        fireEvent.click(screen.getByRole('tab', { name: 'Poly' }));
        polyDisplay = screen.getByTestId('tuner-poly-display');
    }

    it('renders the idle half-circle dial with Strum all open strings and six en dashes', () => {
        selectPolyMode();

        expect(screen.getByRole('img', { name: 'Poly tuner display' })).toBeInTheDocument();
        expect(within(polyDisplay).getByText('Strum all open strings')).toBeInTheDocument();
        expect(within(polyDisplay).getByText('Confidence 0%')).toBeInTheDocument();
        for (const label of ['E2', 'A2', 'D3', 'G3', 'B3', 'E4']) {
            expect(within(polyDisplay).getByText(label)).toBeInTheDocument();
        }
        expect(within(polyDisplay).getAllByText('–')).toHaveLength(6);
        expect(within(polyDisplay).queryByText(CENTS_READOUT)).not.toBeInTheDocument();
    });

    it('renders each sounding string with its cents offset after a full open chord', () => {
        selectPolyMode();
        act(() => {
            updateTunerTelemetry(DEVICE_ID, {
                polyStrings: [
                    { active: true, cents: 0, confidence: 0.9 },
                    { active: true, cents: 3.4, confidence: 0.85 },
                    { active: true, cents: -2.1, confidence: 0.8 },
                    { active: true, cents: 1.2, confidence: 0.75 },
                    { active: true, cents: -0.6, confidence: 0.7 },
                    { active: true, cents: 5.8, confidence: 0.65 },
                ],
            });
        });

        for (const readout of ['+0.0', '+3.4', '−2.1', '+1.2', '−0.6', '+5.8']) {
            expect(within(polyDisplay).getByText(readout)).toBeInTheDocument();
        }
        expect(within(polyDisplay).queryByText('–')).not.toBeInTheDocument();
    });

    it('renders center dome readouts and needle pieces colored by zone and scaled by confidence', () => {
        selectPolyMode();
        act(() => {
            updateTunerTelemetry(DEVICE_ID, {
                active: true,
                noteName: 'A',
                octave: 2,
                frequency: 110.6,
                cents: 0.8,
                confidence: 0.94,
                polyStrings: [
                    { active: true, cents: -1.2, confidence: 0.9 },
                    { active: true, cents: 0.8, confidence: 0.94 },
                    { active: true, cents: -8.4, confidence: 0.88 },
                    { active: true, cents: 1.1, confidence: 0.9 },
                    { active: false, cents: 0, confidence: 0 },
                    { active: true, cents: 14.5, confidence: 0.8 },
                ],
            });
        });

        expect(within(polyDisplay).getByText('110.6 Hz', { exact: false })).toBeInTheDocument();
        expect(within(polyDisplay).getByText('target 110.5 Hz')).toBeInTheDocument();
        expect(within(polyDisplay).getByText('+0.8 ct')).toBeInTheDocument();
        expect(within(polyDisplay).getByText('Confidence 94%')).toBeInTheDocument();

        const ring1 = buildPolyRingGeometry(1);
        const ray1 = polyDisplay.querySelector(`path[d="${rayPath(0.8, ring1.r0 + 4, ring1.r1 - 4)}"]`);
        expect(ray1).toHaveAttribute('stroke', 'var(--color-device-scoring)');
        expect(ray1).toHaveAttribute('stroke-width', '6.7');

        const ring2 = buildPolyRingGeometry(2);
        const ray2 = polyDisplay.querySelector(`path[d="${rayPath(-8.4, ring2.r0 + 4, ring2.r1 - 4)}"]`);
        expect(ray2).toHaveAttribute('stroke', 'var(--color-part-amber)');
        expect(ray2).toHaveAttribute('stroke-width', '6.4');

        const ring5 = buildPolyRingGeometry(5);
        const ray5 = polyDisplay.querySelector(`path[d="${rayPath(14.5, ring5.r0 + 4, ring5.r1 - 4)}"]`);
        expect(ray5).toHaveAttribute('stroke', 'var(--color-part-red)');
        expect(ray5).toHaveAttribute('stroke-width', '6.0');
    });

    it('clamps needle pieces beyond ±50 ct while showing the true unclamped readout', () => {
        selectPolyMode();
        act(() => {
            updateTunerTelemetry(DEVICE_ID, {
                polyStrings: [
                    { active: true, cents: 62.4, confidence: 0.8 },
                    { active: true, cents: -75, confidence: 0.4 },
                ],
            });
        });

        expect(within(polyDisplay).getByText('+62.4')).toBeInTheDocument();
        expect(within(polyDisplay).getByText('−75.0')).toBeInTheDocument();

        const ring0 = buildPolyRingGeometry(0);
        const clampedSharp = polyDisplay.querySelector(`path[d="${rayPath(50, ring0.r0 + 4, ring0.r1 - 4)}"]`);
        expect(clampedSharp).toHaveAttribute('stroke', 'var(--color-part-red)');

        const ring1 = buildPolyRingGeometry(1);
        const clampedFlat = polyDisplay.querySelector(`path[d="${rayPath(-50, ring1.r0 + 4, ring1.r1 - 4)}"]`);
        expect(clampedFlat).toHaveAttribute('stroke', 'var(--color-part-red)');
    });

    it('shows the desktop engine notice when desktop has no string readings even with active mono pitch', () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        selectPolyMode();
        act(() => {
            updateTunerTelemetry(DEVICE_ID, {
                active: true,
                noteName: 'A',
                octave: 4,
                frequency: 440,
                cents: 0,
                confidence: 0.95,
                polyStrings: [],
            });
        });

        expect(within(polyDisplay).getByText('No string readings from this engine')).toBeInTheDocument();
        expect(within(polyDisplay).getByText('Confidence 95%')).toBeInTheDocument();
        expect(within(polyDisplay).queryByText(/target /)).not.toBeInTheDocument();
        expect(within(polyDisplay).getAllByText('–')).toHaveLength(6);
    });

    it('updates a detuned string on its own row and settles on the latest frame', () => {
        selectPolyMode();
        act(() => {
            updateTunerTelemetry(DEVICE_ID, allOpenStrings());
        });
        expect(within(polyDisplay).getAllByText('+0.0')).toHaveLength(6);

        act(() => {
            updateTunerTelemetry(DEVICE_ID, {
                polyStrings: [
                    { active: true, cents: 0, confidence: 0.9 },
                    { active: true, cents: -14.2, confidence: 0.8 },
                    { active: true, cents: 0, confidence: 0.8 },
                    { active: true, cents: 0, confidence: 0.8 },
                    { active: true, cents: 0, confidence: 0.8 },
                    { active: true, cents: 0, confidence: 0.8 },
                ],
            });
        });

        expect(within(polyDisplay).getByText('−14.2')).toBeInTheDocument();
        expect(within(polyDisplay).getAllByText('+0.0')).toHaveLength(5);
    });

    it('returns a released string to its silence state without touching the others', () => {
        selectPolyMode();
        act(() => {
            updateTunerTelemetry(DEVICE_ID, allOpenStrings());
        });

        act(() => {
            updateTunerTelemetry(DEVICE_ID, {
                polyStrings: [
                    { active: true, cents: 0, confidence: 0.9 },
                    { active: true, cents: 0, confidence: 0.85 },
                    { active: true, cents: 0, confidence: 0.8 },
                    { active: false, cents: 0, confidence: 0.02 },
                    { active: true, cents: 0, confidence: 0.7 },
                    { active: true, cents: 0, confidence: 0.65 },
                ],
            });
        });

        expect(within(polyDisplay).getAllByText('–')).toHaveLength(1);
        expect(within(polyDisplay).getAllByText('+0.0')).toHaveLength(5);
    });

    it('clears every row when the publication goes quiet, as on device bypass', () => {
        // The worklet zeroes the slot on the bypass transition (covered at the
        // processor level in scoringProcessor.spec); to the panel that arrives
        // as a frame with no active strings.
        selectPolyMode();
        act(() => {
            updateTunerTelemetry(DEVICE_ID, allOpenStrings());
        });
        expect(within(polyDisplay).getAllByText('+0.0')).toHaveLength(6);

        act(() => {
            updateTunerTelemetry(DEVICE_ID, { active: false, polyStrings: [] });
        });

        expect(within(polyDisplay).getAllByText('–')).toHaveLength(6);
        expect(within(polyDisplay).queryByText(CENTS_READOUT)).not.toBeInTheDocument();
    });

    it('drives the engine poly tracker off and back on across mode switches', () => {
        render(<TunerPanel deviceId={DEVICE_ID} />);

        fireEvent.click(screen.getByRole('tab', { name: 'Poly' }));
        fireEvent.click(screen.getByRole('tab', { name: 'Needle' }));
        fireEvent.click(screen.getByRole('tab', { name: 'Poly' }));

        // Entering Poly arms the guitar string set and the tracker; leaving
        // disarms the tracker; re-entering re-arms both.
        expect(vi.mocked(updateDeviceParam).mock.calls).toEqual([
            ['track-1', DEVICE_ID, 'instrument', 0],
            ['track-1', DEVICE_ID, 'poly', 1],
            ['track-1', DEVICE_ID, 'poly', 0],
            ['track-1', DEVICE_ID, 'instrument', 0],
            ['track-1', DEVICE_ID, 'poly', 1],
        ]);
        // The display is showing the poly rows again after the round trip.
        expect(screen.getByTestId('tuner-poly-display')).toBeInTheDocument();
    });

    it('reflects the selected mode through the real setDisplayMode use case', () => {
        render(<TunerPanel deviceId={DEVICE_ID} />);

        fireEvent.click(screen.getByRole('tab', { name: 'Poly' }));

        expect(screen.getByRole('tab', { name: 'Poly' })).toHaveAttribute('aria-selected', 'true');
        expect(tunerStore.value?.[DEVICE_ID]?.mode).toBe('poly');
    });
});
