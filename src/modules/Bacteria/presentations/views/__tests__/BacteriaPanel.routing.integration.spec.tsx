import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { spy } from '#/infra/di/testing/spy';
import { type Device, trackStore } from '#/modules/Arrangement/stores';
import { normalizeTrack } from '#/modules/Arrangement/useCases';

import { bacteriaStore } from '../../../stores/bacteriaStore';
import { bacteriaParamBridgeDependencies } from '../../../useCases/bacteriaParamBridge/bacteriaParamBridgeDependencies';
import { paramBatcher } from '../../../useCases/bacteriaParamBridge/helpers';
import { setBacteriaParamWithAudio } from '../../../useCases/bacteriaParamBridge/setBacteriaParamWithAudio';
import { BacteriaPanel } from '../BacteriaPanel';

const TRACK_ID = 'bass';
const DEVICE_ID = 'bass-bacteria';
const OTHER_DEVICE_ID = 'guitar-bacteria';

const ports = spy<Pick<typeof bacteriaParamBridgeDependencies, 'updateDeviceParam' | 'persistDeviceParam'>>();

function makeTrack(id: string, deviceId: string, parameterValues: Device['parameterValues']) {
    return normalizeTrack({
        id,
        name: id,
        kind: 'audio',
        devices: [{ id: deviceId, name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues }],
    });
}

function renderPanels() {
    render(
        <>
            <section aria-label="Guitar effect">
                <BacteriaPanel deviceId={OTHER_DEVICE_ID} />
            </section>
            <section aria-label="Bass effect">
                <BacteriaPanel deviceId={DEVICE_ID} />
            </section>
        </>
    );
    return {
        bass: within(screen.getByRole('region', { name: 'Bass effect' })),
        guitar: within(screen.getByRole('region', { name: 'Guitar effect' })),
    };
}

function bandControls(panel: ReturnType<typeof within>, bandNumber: number) {
    const row = panel.getByText(`Band ${bandNumber}`, { selector: 'span' }).parentElement;
    if (!row) {
        throw new Error(`Band ${bandNumber} has no routing controls`);
    }
    return within(row);
}

async function flushScheduledWrites(): Promise<void> {
    // Clicks register their parameter update before this animation-frame callback.
    await act(async () => {
        await new Promise<number>((resolve) => requestAnimationFrame(resolve));
    });
}

describe('Bacteria crossover and band routing', () => {
    beforeEach(() => {
        ports.updateDeviceParam.mockClear();
        ports.persistDeviceParam.mockClear();
        injectDependencies(setBacteriaParamWithAudio, {
            ...bacteriaParamBridgeDependencies,
            updateDeviceParam: ports.updateDeviceParam,
            persistDeviceParam: ports.persistDeviceParam,
        } satisfies typeof bacteriaParamBridgeDependencies);
        trackStore.set({
            tracks: [
                makeTrack('guitar', OTHER_DEVICE_ID, { bandCount: 3, band1_routingMode: 1 }),
                makeTrack(TRACK_ID, DEVICE_ID, {
                    bandCount: 3,
                    band0_routingMode: 0,
                    band1_routingMode: 0,
                    band2_routingMode: 1,
                }),
            ],
            selectedTrackId: 'guitar',
            ghostClips: [],
        });
    });

    afterEach(() => {
        cleanup();
        paramBatcher.cancelAll();
        Container.clear();
        bacteriaStore.set({});
        trackStore.set(null);
    });

    it('switches Build from LR4 to Linear and back on the panel’s own track and device', async () => {
        const { bass, guitar } = renderPanels();
        fireEvent.click(bass.getByRole('button', { name: 'Split' }));
        fireEvent.click(guitar.getByRole('button', { name: 'Split' }));
        const lr4 = bass.getByRole('button', { name: 'LR4', pressed: true });
        const linear = bass.getByRole('button', { name: 'Linear', pressed: false });

        fireEvent.click(linear);

        expect(linear).toHaveAttribute('aria-pressed', 'true');
        expect(lr4).toHaveAttribute('aria-pressed', 'false');
        expect(guitar.getByRole('button', { name: 'LR4' })).toHaveAttribute('aria-pressed', 'true');
        await flushScheduledWrites();
        expect(ports.updateDeviceParam.mock.calls).toEqual([[TRACK_ID, DEVICE_ID, 'crossoverMode', 1]]);

        fireEvent.click(lr4);

        expect(lr4).toHaveAttribute('aria-pressed', 'true');
        expect(linear).toHaveAttribute('aria-pressed', 'false');
        await flushScheduledWrites();
        expect(ports.updateDeviceParam.mock.calls).toEqual([
            [TRACK_ID, DEVICE_ID, 'crossoverMode', 1],
            [TRACK_ID, DEVICE_ID, 'crossoverMode', 0],
        ]);
    });

    it('changes only the chosen band’s Route override and sends its zero-based parameter to the engine', async () => {
        const { bass, guitar } = renderPanels();
        fireEvent.click(bass.getByRole('button', { name: 'Route' }));
        fireEvent.click(guitar.getByRole('button', { name: 'Route' }));
        const bassBand = bandControls(bass, 2);
        const serial = bassBand.getByRole('button', { name: 'serial', pressed: true });
        const midSide = bassBand.getByRole('button', { name: 'M/S', pressed: false });

        fireEvent.click(midSide);

        expect(midSide).toHaveAttribute('aria-pressed', 'true');
        expect(serial).toHaveAttribute('aria-pressed', 'false');
        expect(bandControls(bass, 1).getByRole('button', { name: 'serial' })).toHaveAttribute('aria-pressed', 'true');
        expect(bandControls(bass, 3).getByRole('button', { name: 'parallel' })).toHaveAttribute('aria-pressed', 'true');
        expect(bandControls(guitar, 2).getByRole('button', { name: 'parallel' })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
        expect(bass.getByRole('button', { name: 'Mid/side' })).toHaveAttribute('aria-pressed', 'false');
        await flushScheduledWrites();
        expect(ports.updateDeviceParam.mock.calls).toEqual([[TRACK_ID, DEVICE_ID, 'band1_routingMode', 2]]);
    });
});
