import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const TRACK = 'crust-historical-project-track';
const LEGACY = 'crust-historical-project-legacy';
const REFERENCE = 'crust-historical-project-reference';
const UNRELATED = 'crust-historical-project-unrelated';

async function captureProject(page: Page) {
    return page.evaluate(
        async ({ entry, trackId, unrelatedId }) => {
            const { arrangement, command, crdt, project }: typeof import('./persistedHydrationEntry') = await import(
                entry
            );
            type Tracks = NonNullable<typeof arrangement.trackStore.value>;
            const projected = arrangement.trackStore.value;
            const root = crdt.getCrdtDoc<{ tracks: Tracks }>('root');
            const track = projected?.tracks.find((candidate) => candidate.id === trackId);
            const rawTrack = root?.tracks.tracks.find((candidate) => candidate.id === trackId);
            const unrelated = projected?.tracks.find((candidate) => candidate.id === unrelatedId);
            if (!projected || !root || !track || !rawTrack || !unrelated || project.projectStore.value?.loading) {
                throw new Error('The imported Crust project must be present in both project views');
            }
            const history = command.captureUndoHistory();
            return {
                projectId: project.projectStore.value?.projectId,
                devices: track.devices,
                rawDevices: rawTrack.devices,
                unrelated,
                projectedTracks: JSON.stringify(projected.tracks),
                rawTracks: JSON.stringify(root.tracks.tracks),
                history: JSON.stringify(history),
            };
        },
        { entry: ENTRY, trackId: TRACK, unrelatedId: UNRELATED }
    );
}

test('imported historical Crust values render within bounds without rewriting the project', async ({ page }) => {
    await setupWorkspace(page);
    await launch_new_project(page);

    const fixture = await page.evaluate(
        async ({ entry, trackId, legacyId, referenceId, unrelatedId }) => {
            const { buildProjectData, applyImportedProjectData, command }: typeof import('./persistedHydrationEntry') =
                await import(entry);
            await command.executeAppAction({
                type: 'addTrack',
                payload: { id: trackId, name: 'Historical Crust pair', kind: 'audio' },
            });
            await command.executeAppAction({
                type: 'addTrack',
                payload: { id: unrelatedId, name: 'Unrelated reference track', kind: 'audio' },
            });
            for (const deviceId of [legacyId, referenceId]) {
                await command.executeAppAction({
                    type: 'addDevice',
                    payload: { trackId, deviceId, deviceType: 'crust' },
                });
            }

            const snapshot = await buildProjectData();
            if (!snapshot) {
                throw new Error('The live project must produce a normal import fixture');
            }
            const data = structuredClone(snapshot.data);
            const projectId = crypto.randomUUID();
            data.meta.projectId = projectId;
            data.meta.name = 'Historical Crust hydration';
            data.meta.createdAt = Date.now();
            data.meta.updatedAt = data.meta.createdAt;
            const active = data.arrangements?.find((candidate) => candidate.id === data.activeArrangementId);
            if (!active?.tracks) {
                throw new Error('The fixture must include its active arrangement');
            }
            for (const tracks of [data.arrangement.tracks, active.tracks.tracks]) {
                const track = tracks.find((candidate) => candidate.id === trackId);
                const legacy = track?.devices.find((candidate) => candidate.id === legacyId);
                const reference = track?.devices.find((candidate) => candidate.id === referenceId);
                const unrelated = tracks.find((candidate) => candidate.id === unrelatedId);
                if (!legacy || !reference || !unrelated) {
                    throw new Error('Both Crust instances and the unrelated track must exist in the fixture');
                }
                legacy.parameterValues = { ...legacy.parameterValues, gain: 99, ceiling: -99, satMix: 0.375 };
                reference.parameterValues = { ...reference.parameterValues, gain: 6.2, ceiling: -1.7, satMix: 0.625 };
                unrelated.gain = 0.42;
            }

            if (!(await applyImportedProjectData({ data, outgoingProject: 'discard' }))) {
                throw new Error('The historical Crust fixture import was refused');
            }
            await command.executeAppAction({ type: 'selectTrack', payload: { trackId } });
            return { projectId };
        },
        { entry: ENTRY, trackId: TRACK, legacyId: LEGACY, referenceId: REFERENCE, unrelatedId: UNRELATED }
    );

    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await expect(inspector.getByTestId(`device-card-${LEGACY}`)).toBeVisible();
    await expect(inspector.getByTestId(`device-card-${REFERENCE}`)).toBeVisible();
    const before = await captureProject(page);
    expect(before.projectId).toBe(fixture.projectId);
    expect(before.devices.map((device) => device.id)).toEqual([LEGACY, REFERENCE]);
    expect(before.devices).toEqual(before.rawDevices);
    expect(before.devices[0].parameterValues).toMatchObject({ gain: 99, ceiling: -99, satMix: 0.375 });
    expect(before.devices[1].parameterValues).toMatchObject({ gain: 6.2, ceiling: -1.7, satMix: 0.625 });
    expect(before.unrelated).toMatchObject({
        id: UNRELATED,
        name: 'Unrelated reference track',
        gain: 0.42,
        devices: [],
    });

    const panel = page.getByRole('region', { name: 'Crust controls', exact: true });
    for (const { deviceId, readout, ceiling } of [
        { deviceId: LEGACY, readout: '+18.0 dB', ceiling: '−6' },
        { deviceId: REFERENCE, readout: '+6.2 dB', ceiling: '−1.7' },
        { deviceId: LEGACY, readout: '+18.0 dB', ceiling: '−6' },
    ]) {
        await inspector.getByTestId(`device-card-${deviceId}`).click();
        await expect(panel).toBeVisible();
        await expect(panel.getByText(readout, { exact: true })).toBeVisible();
        await expect(panel.getByRole('spinbutton', { name: 'Output ceiling in dBTP', exact: true })).toHaveValue(
            ceiling
        );
        expect(await captureProject(page)).toEqual(before);
        await page.getByRole('button', { name: 'Close Crust', exact: true }).click();
        await expect(panel).toBeHidden();
        expect(await captureProject(page)).toEqual(before);
    }
});
