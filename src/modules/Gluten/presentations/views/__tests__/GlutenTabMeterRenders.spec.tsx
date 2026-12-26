import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { glutenMeterStore, glutenStore, updateGlutenMeters } from '../../../stores/glutenStore';
import { GlutenPanel } from '../GlutenPanel';

const renders = vi.hoisted(() => ({ routing: 0, advanced: 0 }));

// Neither strip calls a hook of its own, so a profiler counts its renders.
vi.mock('../GlutenRoutingStrip', async (importOriginal) => {
    const original = await importOriginal<typeof import('../GlutenRoutingStrip')>();
    const { Profiler } = await import('react');
    const GlutenRoutingStrip: typeof original.GlutenRoutingStrip = (props) => (
        <Profiler
            id="routing-strip"
            onRender={() => {
                renders.routing += 1;
            }}
        >
            <original.GlutenRoutingStrip {...props} />
        </Profiler>
    );
    return { GlutenRoutingStrip };
});
vi.mock('../GlutenAdvancedStrip', async (importOriginal) => {
    const original = await importOriginal<typeof import('../GlutenAdvancedStrip')>();
    const { Profiler } = await import('react');
    const GlutenAdvancedStrip: typeof original.GlutenAdvancedStrip = (props) => (
        <Profiler
            id="advanced-strip"
            onRender={() => {
                renders.advanced += 1;
            }}
        >
            <original.GlutenAdvancedStrip {...props} />
        </Profiler>
    );
    return { GlutenAdvancedStrip };
});

const DEVICE_ID = 'gluten-tab-renders';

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
        ['Routing', 'routing'],
        ['Advanced', 'advanced'],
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
