import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { glutenMeterStore, glutenStore, updateGlutenMeters } from '../../../stores/glutenStore';
import { GlutenPanel } from '../GlutenPanel';

const renders = vi.hoisted(() => ({ panel: vi.fn(), curve: vi.fn() }));

// A hook runs on every render of its component, so counting its calls counts those renders. The panel is
// the one reader of the track list here, and the curve the one user of the threshold drag.
vi.mock('#/infra/store/useStore', async (importOriginal) => {
    const original = await importOriginal<typeof import('#/infra/store/useStore')>();
    const { trackStore } = await import('#/modules/Arrangement/stores');
    const useStore: typeof original.useStore = (store, defaultValue) => {
        if (Object.is(store, trackStore)) {
            renders.panel();
        }
        return original.useStore(store, defaultValue);
    };
    return { ...original, useStore };
});
vi.mock('../../hooks/useThresholdDrag', async (importOriginal) => {
    const original = await importOriginal<typeof import('../../hooks/useThresholdDrag')>();
    const useThresholdDrag: typeof original.useThresholdDrag = (threshold, onThresholdChange) => {
        renders.curve();
        return original.useThresholdDrag(threshold, onThresholdChange);
    };
    return { useThresholdDrag };
});
// The history draws on a canvas jsdom does not have; this shows what it is given.
vi.mock('../../components/GrHistory', () => ({
    GrHistory: ({ grDb }: { grDb: number }) => <span data-testid="history">{grDb}</span>,
}));

const DEVICE_ID = 'gluten-meter-renders';

const TICKS = [
    { grDb: -3.2, inputDb: -12, outputDb: -9, crest: 7.4, phaseCorr: 0.5, latency: 96 },
    { grDb: -5.6, inputDb: -8, outputDb: -7, crest: 8.1, phaseCorr: 0.25, latency: 128 },
    { grDb: -1.4, inputDb: -21, outputDb: -18, crest: 6.3, phaseCorr: 0.75, latency: 64 },
];

describe('GlutenPanel meter ticks', () => {
    beforeEach(() => {
        glutenStore.set({});
        glutenMeterStore.set({});
    });

    it('redraws the readings and the dot, and neither the panel nor the curve', () => {
        const { container } = render(<GlutenPanel deviceId={DEVICE_ID} />);
        const panelRenders = renders.panel.mock.calls.length;
        const curveRenders = renders.curve.mock.calls.length;
        expect(panelRenders).toBeGreaterThan(0);
        expect(curveRenders).toBeGreaterThan(0);

        for (const tick of TICKS) {
            act(() => updateGlutenMeters(DEVICE_ID, tick));

            for (const reading of [
                `${Math.abs(tick.grDb).toFixed(1)} dB`,
                `${tick.crest.toFixed(1)} dB`,
                tick.phaseCorr.toFixed(2),
                `${tick.latency} smp`,
                `${tick.inputDb.toFixed(1)} dB`,
                `${tick.outputDb.toFixed(1)} dB`,
            ]) {
                expect(screen.getByText(reading)).toBeInTheDocument();
            }
            expect(screen.getByTestId('history')).toHaveTextContent(String(tick.grDb));
            expect(screen.getByRole('meter', { name: 'Init gain reduction meter' })).toHaveAttribute(
                'aria-valuetext',
                `${tick.grDb.toFixed(1)} dB of gain reduction`
            );
            expect(container.querySelector('[data-slot="curve-level"]')).toHaveAttribute(
                'cx',
                `${(100 * (tick.inputDb + 60)) / 60}%`
            );
        }

        expect(renders.panel).toHaveBeenCalledTimes(panelRenders);
        expect(renders.curve).toHaveBeenCalledTimes(curveRenders);
    });
});
