import { type ReactElement } from 'react';

import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { DEFAULT_PATCH } from '../../../models/BacteriaPatch';
import { bacteriaStore, DEFAULT_BACTERIA_STATE, updateBacteriaMeters } from '../../../stores/bacteriaStore';
import { BacteriaPanel } from '../BacteriaPanel';

const layout = vi.hoisted(() => ({ width: 1168 }));

vi.mock('../../components/FitRendererWidth', () => ({
    FitRendererWidth: ({ children }: { children: (width: number) => ReactElement }) => children(layout.width),
}));

const DEVICE_ID = 'bacteria-path';

/** Two bands in Parallel with a linear-phase crossover. */
const PARALLEL = { bandCount: 2, globalRouting: 1, crossoverMode: 1, crossoverFreq1: 800 };
const SERIAL_WITH_FIRST_BAND_MUTED = { bandCount: 2, globalRouting: 0, band0_mute: 1 };

function save(parameterValues: Record<string, number>): void {
    const track: Track = createTrack({ id: 'path-track', name: 'Guitar', kind: 'audio' });
    const devices = [{ id: DEVICE_ID, name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues }];
    act(() => trackStore.set({ tracks: [{ ...track, devices }], selectedTrackId: track.id, ghostClips: [] }));
}

function meter(inputDb: number, firstBandDb: number): void {
    act(() => updateBacteriaMeters(DEVICE_ID, inputDb, -100, [firstBandDb, -40, -100, -100, -100, -100]));
}

const firstLane = () => document.querySelector('g[data-lane="0"]');
const firstStrand = () => firstLane()?.querySelector('[data-strand]');
const firstCurve = () => document.querySelector('path[data-curve]')?.getAttribute('d');
const firstName = () => screen.getByRole('button', { name: 'Band 1' });

describe('Bacteria signal path readings', () => {
    afterEach(() => {
        cleanup();
        layout.width = 1168;
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        bacteriaStore.set({});
    });

    it('draws the measured levels, the input level, bypass and the crossover revision on the lanes', () => {
        save({ ...PARALLEL, linearCrossoverRevision: 2 });
        render(<BacteriaPanel deviceId={DEVICE_ID} />);

        meter(-20, -27);
        expect(firstName()).toHaveAccessibleDescription('−27.0 dB');
        expect(firstStrand()).toHaveAttribute('stroke-width', '6.0');

        meter(-20, -13.5);
        expect(firstName()).toHaveAccessibleDescription('−13.5 dB');
        expect(firstStrand()).toHaveAttribute('stroke-width', '9.0');

        const corrected = firstCurve();
        save(PARALLEL);
        expect(firstCurve()).not.toBe(corrected);

        save({ ...PARALLEL, bypass: 1 });
        expect(firstName()).toHaveAccessibleDescription('Off');
        expect(firstStrand()).toHaveClass('stroke-choice-idle');
        expect(firstLane()).not.toHaveAttribute('class');

        // In Serial the signal passes a muted first band as loud as it came in.
        save(SERIAL_WITH_FIRST_BAND_MUTED);
        meter(-13.5, -100);
        expect(firstStrand()).toHaveAttribute('stroke-width', '9.0');
        meter(-27, -100);
        expect(firstStrand()).toHaveAttribute('stroke-width', '6.0');
    });

    it('moves focus to the lane’s name when the focused station leaves the narrow path', () => {
        layout.width = 420;
        const patch = { ...DEFAULT_PATCH, bandCount: 4, globalRouting: 'mid-side' as const };
        const bands = patch.bands.map((band, index) => (index === 2 ? { ...band, chorusEnabled: true } : band));
        const state = { ...DEFAULT_BACTERIA_STATE, activeBand: 2, patch: { ...patch, bands } };
        bacteriaStore.set({ [DEVICE_ID]: state });
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        act(() => screen.getByRole('button', { name: 'Band 3 Chorus, on' }).focus());

        act(() => bacteriaStore.set({ [DEVICE_ID]: { ...state, patch } }));

        const path = within(screen.getByRole('grid', { name: 'Signal path' }));
        expect(path.getByRole('button', { name: 'Band 3' })).toHaveFocus();
    });
});
