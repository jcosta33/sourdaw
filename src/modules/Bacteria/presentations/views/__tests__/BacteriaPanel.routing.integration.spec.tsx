import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { spy } from '#/infra/di/testing/spy';
import { type Device, trackStore } from '#/modules/Arrangement/stores';
import { normalizeTrack } from '#/modules/Arrangement/useCases';

import { bacteriaStore, getBacteriaState } from '../../../stores/bacteriaStore';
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

/** Chooses a band in the signal path and returns its routing choice. */
function bandRouting(panel: ReturnType<typeof renderPanels>['bass'], bandNumber: number) {
    fireEvent.click(panel.getByRole('button', { name: `Band ${bandNumber}` }));
    return within(panel.getByRole('group', { name: `Band ${bandNumber} routing` }));
}

async function flushScheduledWrites(): Promise<void> {
    // Clicks register their parameter update before this animation-frame callback.
    await act(async () => {
        await new Promise<number>((resolve) => requestAnimationFrame(resolve));
    });
}

describe('Bacteria band routing', () => {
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

    it('changes only the chosen band’s routing and sends its zero-based parameter to the engine', async () => {
        const { bass, guitar } = renderPanels();
        const bassBand = bandRouting(bass, 2);
        const serial = bassBand.getByRole('button', { name: 'Serial', pressed: true });
        const midSide = bassBand.getByRole('button', { name: 'Mid/side', pressed: false });

        fireEvent.click(midSide);

        expect(midSide).toHaveAttribute('aria-pressed', 'true');
        expect(serial).toHaveAttribute('aria-pressed', 'false');
        expect(bandRouting(bass, 1).getByRole('button', { name: 'Serial' })).toHaveAttribute('aria-pressed', 'true');
        expect(bandRouting(bass, 3).getByRole('button', { name: 'Parallel' })).toHaveAttribute('aria-pressed', 'true');
        expect(bandRouting(guitar, 2).getByRole('button', { name: 'Parallel' })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
        const globalRouting = within(bass.getByRole('group', { name: 'Routing' }));
        expect(globalRouting.getByRole('button', { name: 'Mid/side' })).toHaveAttribute('aria-pressed', 'false');
        await flushScheduledWrites();
        expect(ports.updateDeviceParam.mock.calls).toEqual([[TRACK_ID, DEVICE_ID, 'band1_routingMode', 2]]);
    });

    it('names the global routing keys apart from a band’s, and a band key leaves the global routing alone', async () => {
        const { bass } = renderPanels();
        const global = within(bass.getByRole('group', { name: 'Routing' }));
        const band1 = within(bass.getByRole('group', { name: 'Band 1 routing' }));

        expect(global.getAllByRole('button', { name: 'Serial' })).toHaveLength(1);

        fireEvent.click(band1.getByRole('button', { name: 'Parallel' }));

        expect(getBacteriaState(DEVICE_ID).patch.bands[0]?.routingMode).toBe('parallel');
        expect(getBacteriaState(DEVICE_ID).patch.globalRouting).toBe('serial');
        await flushScheduledWrites();
        expect(ports.updateDeviceParam.mock.calls).toEqual([[TRACK_ID, DEVICE_ID, 'band0_routingMode', 1]]);
    });
});
