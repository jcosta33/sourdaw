import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { glutenMeterStore, glutenStore, updateGlutenMeters } from '../../../stores/glutenStore';
import { reductionY } from '../../helpers/glutenLevelHistory';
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

    it('redraws the readings, the dot and the history, and neither the panel nor the curve', () => {
        let now = 16_000;
        let frames: FrameRequestCallback[] = [];
        const runFrames = (): void => {
            const due = frames;
            frames = [];
            for (const frame of due) {
                frame(now);
            }
        };
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
        vi.stubGlobal('cancelAnimationFrame', () => undefined);

        const { container } = render(<GlutenPanel deviceId={DEVICE_ID} />);
        const panelRenders = renders.panel.mock.calls.length;
        const curveRenders = renders.curve.mock.calls.length;
        expect(panelRenders).toBeGreaterThan(0);
        expect(curveRenders).toBeGreaterThan(0);

        for (const tick of TICKS) {
            // Far enough apart that no two ticks share a point of the history.
            now += 200;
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
            // The history draws in its own frame, with the newest reading at the right edge.
            runFrames();
            expect(container.querySelector('[data-slot="history-reduction-line"]')?.getAttribute('d')).toMatch(
                new RegExp(`834\\.0 ${reductionY(tick.grDb).toFixed(1)}$`, 'u')
            );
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
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });
});
