import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { glutenMeterStore, glutenStore, updateGlutenMeters } from '../../../stores/glutenStore';
import { GlutenPanel } from '../GlutenPanel';

const renders = vi.hoisted(() => ({ detector: 0, sidechain: 0 }));

// Neither strip calls a hook of its own, so a profiler counts its renders.
vi.mock('../GlutenDetectorStrip', async (importOriginal) => {
    const original = await importOriginal<typeof import('../GlutenDetectorStrip')>();
    const { Profiler } = await import('react');
    const GlutenDetectorStrip: typeof original.GlutenDetectorStrip = (props) => (
        <Profiler
            id="detector-strip"
            onRender={() => {
                renders.detector += 1;
            }}
        >
            <original.GlutenDetectorStrip {...props} />
        </Profiler>
    );
    return { GlutenDetectorStrip };
});
vi.mock('../GlutenSidechainStrip', async (importOriginal) => {
    const original = await importOriginal<typeof import('../GlutenSidechainStrip')>();
    const { Profiler } = await import('react');
    const GlutenSidechainStrip: typeof original.GlutenSidechainStrip = (props) => (
        <Profiler
            id="sidechain-strip"
            onRender={() => {
                renders.sidechain += 1;
            }}
        >
            <original.GlutenSidechainStrip {...props} />
        </Profiler>
    );
    return { GlutenSidechainStrip };
});

const DEVICE_ID = 'gluten-strip-renders';

const TICK = { grDb: -3.2, inputDb: -12, outputDb: -9, crest: 7.4, phaseCorr: 0.5, latency: 0 };

beforeEach(() => {
    glutenStore.set({});
    glutenMeterStore.set({});
});

afterEach(() => {
    cleanup();
});

describe('a meter tick', () => {
    it.each([
        ['Detector', 'detector'],
        ['Sidechain', 'sidechain'],
    ] as const)('redraws the readings and not the %s strip', (tab, strip) => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name: tab }));
        const before = renders[strip];
        expect(before).toBeGreaterThan(0);

        act(() => updateGlutenMeters(DEVICE_ID, TICK));

        expect(within(screen.getByRole('group', { name: 'Meter readings' })).getByText('3.2 dB')).toBeInTheDocument();
        expect(renders[strip]).toBe(before);
    });
});
