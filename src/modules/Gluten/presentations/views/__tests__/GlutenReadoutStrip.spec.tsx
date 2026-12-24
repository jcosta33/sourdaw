import { act, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type GlutenMeterValues, glutenMeterStore, glutenStore, updateGlutenMeters } from '../../../stores/glutenStore';
import { GlutenPanel } from '../GlutenPanel';

const engine = vi.hoisted(() => ({ sampleRate: 0 }));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioSampleRate: () => engine.sampleRate,
}));

const DEVICE_ID = 'gluten-readout-strip';

const METERS = { grDb: -11.2, inputDb: -4, outputDb: 1.25, crest: 12.4, phaseCorr: 0.92, latency: 441 };

/** Each name with the value printed beside it, in the order shown. */
function readings(): [string, string][] {
    const group = screen.getByRole('group', { name: 'Meter readings' });
    return ['Input', 'Output', 'Grab', 'Crest', 'Phase', 'Latency'].map((name) => [
        name,
        within(group).getByText(name).nextElementSibling?.textContent ?? '',
    ]);
}

function publish(meters: Partial<GlutenMeterValues>): void {
    act(() => updateGlutenMeters(DEVICE_ID, { ...METERS, ...meters }));
}

describe('the readings at the foot of the Gluten panel', () => {
    beforeEach(() => {
        glutenStore.set({});
        glutenMeterStore.set({});
        engine.sampleRate = 44_100;
    });

    it('reads silence before the first meter', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);

        expect(readings()).toEqual([
            ['Input', '−∞ dB'],
            ['Output', '−∞ dB'],
            ['Grab', '0.0 dB'],
            ['Crest', '0.0 dB'],
            ['Phase', '+1.00'],
            ['Latency', '0.0 ms'],
        ]);
    });

    it('reads the meters, with a real minus and the reduction unsigned', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);

        publish({});

        expect(readings()).toEqual([
            ['Input', '−4.0 dB'],
            ['Output', '1.3 dB'],
            ['Grab', '11.2 dB'],
            ['Crest', '12.4 dB'],
            ['Phase', '+0.92'],
            ['Latency', '10.0 ms'],
        ]);
    });

    it.each([
        [-0.3, '−0.30'],
        [-0.001, '0.00'],
        [0, '0.00'],
        [-1, '−1.00'],
    ])('reads a correlation of %s as %s', (phaseCorr, reading) => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);

        publish({ phaseCorr });

        expect(readings()[4]).toEqual(['Phase', reading]);
    });

    it.each([
        [44_100, '10.0 ms'],
        [96_000, '4.6 ms'],
    ])('turns the latency into time at an engine rate of %i', (sampleRate, reading) => {
        engine.sampleRate = sampleRate;
        render(<GlutenPanel deviceId={DEVICE_ID} />);

        publish({ latency: 441 });

        expect(readings()[5]).toEqual(['Latency', reading]);
    });

    // jsdom lays nothing out, so this holds the width classes.
    it('reserves a width for the running values and none for the latency', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const group = screen.getByRole('group', { name: 'Meter readings' });
        const reserved = ['Input', 'Output', 'Grab', 'Crest', 'Phase', 'Latency'].map((name) => {
            const value = within(group).getByText(name).nextElementSibling;
            return [name, /(?:^|\s)w-\[(\w+)\]/u.exec(value?.className ?? '')?.[1] ?? null];
        });

        expect(reserved).toEqual([
            ['Input', '8ch'],
            ['Output', '8ch'],
            ['Grab', '7ch'],
            ['Crest', '7ch'],
            ['Phase', '5ch'],
            ['Latency', null],
        ]);
    });

    it('announces nothing as the numbers run', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const group = screen.getByRole('group', { name: 'Meter readings' });

        expect(group.closest('[aria-live]')).toBeNull();
        expect(group.querySelector('[aria-live], [role="status"]')).toBeNull();
    });
});
