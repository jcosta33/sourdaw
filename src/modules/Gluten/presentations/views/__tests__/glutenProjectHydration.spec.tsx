import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { getGlutenState, glutenMeterStore, glutenStore, setGlutenParam } from '../../../stores/glutenStore';
import { hydrateGlutenPatchFromProject } from '../../../useCases/glutenParamBridge/hydrateGlutenPatchFromProject';
import { GlutenPanel } from '../GlutenPanel';

const DEVICE_ID = 'gluten-project-device';

function glutenTrack(parameterValues: Record<string, number>, presetName?: string): Track {
    const data: { disclosureTier: string; presetName?: string } = { disclosureTier: 'lab' };
    if (presetName) {
        data.presetName = presetName;
    }
    return {
        ...createTrack({ id: 'track-1', name: 'Drum bus', kind: 'audio' }),
        devices: [
            {
                id: DEVICE_ID,
                name: 'Gluten',
                type: 'gluten',
                bypassed: false,
                parameterValues,
                deviceState: { version: 1, data },
            },
        ],
    };
}

describe('GlutenPanel project hydration', () => {
    beforeEach(() => {
        glutenStore.set({});
        glutenMeterStore.set({});
        trackStore.set({
            tracks: [
                glutenTrack({
                    topology: 3,
                    ratio: 20,
                    attack: 0.02,
                    oversampling: 3,
                    recovery: 4.9,
                    vcaType: 1.9,
                    mix: 2,
                }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
    });

    it('derives topology-specific travel from the project value replayed by the engine', async () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);

        const ratio = await screen.findByRole('slider', { name: 'Ratio' });
        const attack = screen.getByRole('slider', { name: 'Attack' });

        expect(ratio.getAttribute('aria-valuemax')).toBe('6');
        expect(attack.getAttribute('aria-valuemin')).toBe('0.5');
        expect(getGlutenState(DEVICE_ID).patch.oversampling).toBe(2);
        expect(getGlutenState(DEVICE_ID).patch.recovery).toBe(4);
        expect(getGlutenState(DEVICE_ID).patch.vcaType).toBe(1);
        expect(getGlutenState(DEVICE_ID).patch.mix).toBe(1);

        act(() => {
            trackStore.set({
                tracks: [glutenTrack({ topology: 0, ratio: 20, attack: 250 })],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
        });

        await waitFor(() => expect(ratio.getAttribute('aria-valuemax')).toBe('20'));
        expect(attack.getAttribute('aria-valuemax')).toBe('250');
    });

    it('matches Rust truncation before resolving a fractional oversampling wire value', () => {
        trackStore.set({
            tracks: [glutenTrack({ oversampling: 1.9 })],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        hydrateGlutenPatchFromProject(DEVICE_ID);

        expect(getGlutenState(DEVICE_ID).patch.oversampling).toBe(1);
    });

    it('restores removed project fields while preserving an unrelated preview and the preset name', async () => {
        trackStore.set({
            tracks: [glutenTrack({ blendAmount: 1, autoMakeup: 1, topology: 2, mix: 0.6 }, 'Drum Glue')],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        await waitFor(() => expect(getGlutenState(DEVICE_ID).patch.blendAmount).toBe(1));
        act(() => {
            setGlutenParam(DEVICE_ID, 'name', 'Drum Glue');
            setGlutenParam(DEVICE_ID, 'attack', 30);
            trackStore.set({
                tracks: [glutenTrack({ mix: 0.6 }, 'Drum Glue')],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
        });
        await waitFor(() => expect(getGlutenState(DEVICE_ID).patch.blendAmount).toBe(0));
        expect(getGlutenState(DEVICE_ID).patch).toMatchObject({
            autoMakeup: false,
            topology: 'vca',
            attack: 30,
            mix: 0.6,
            name: 'Drum Glue',
        });
        expect(screen.getByRole('slider', { name: 'Stage 2' })).toHaveAttribute('aria-valuenow', '0');

        act(() => {
            trackStore.set({
                tracks: [glutenTrack({ blendAmount: 1, autoMakeup: 1, topology: 2, mix: 0.6 }, 'Drum Glue')],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
        });
        await waitFor(() =>
            expect(screen.getByRole('slider', { name: 'Stage 2' })).toHaveAttribute('aria-valuenow', '1')
        );
        expect(getGlutenState(DEVICE_ID).patch.attack).toBe(30);
    });

    it('restores the linked Amount values when the project removes Amount', async () => {
        trackStore.set({
            tracks: [glutenTrack({ amount: 80, threshold: -12 })],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        await waitFor(() => expect(getGlutenState(DEVICE_ID).patch.ratio).toBeCloseTo(6.8));

        act(() => {
            trackStore.set({
                tracks: [glutenTrack({ threshold: -12 })],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
        });
        await waitFor(() =>
            expect(getGlutenState(DEVICE_ID).patch).toMatchObject({
                amount: 50,
                threshold: -12,
                ratio: 4,
            })
        );
    });
});
