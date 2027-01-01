import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const DEVICE = 'crumbs-replacement-device';
const TRACK = 'crumbs-replacement-track';

test('project replacement keeps Crumbs sample state with its owner', async ({ page }) => {
    test.setTimeout(180_000);
    await setupWorkspace(page);
    await launch_new_project(page);

    const inputs = await page.evaluate(
        async ({ deviceId, trackId }) => {
            const [{ buildProjectData }, { createTrack }] = await Promise.all([
                import('/src/modules/Project/useCases/projectPersistence/fileIO/buildProjectData.ts'),
                import('/src/modules/Arrangement/useCases/index.ts'),
            ]);
            const snapshot = await buildProjectData();
            if (!snapshot) {
                throw new Error('Expected a project snapshot');
            }
            function createActiveSample(path: string | null, index: number) {
                if (path === null) {
                    return null;
                }
                return {
                    sampleId: index + 1,
                    sampleRate: 48000,
                    channels: 1,
                    frameCount: 48000,
                    durationSecs: 1,
                    detectedRoot: 60,
                    detectedBpm: null,
                    category: 'tonal',
                    filePath: path,
                    fileName: path.slice(1),
                };
            }
            return ['/crumbs-a.wav', null, '/crumbs-b.wav'].map((path, index) => {
                const data = structuredClone(snapshot.data);
                data.meta.projectId = crypto.randomUUID();
                data.meta.name = `Crumbs replacement ${index}`;
                data.meta.createdAt = Date.now() + index;
                data.meta.updatedAt = data.meta.createdAt;
                const activeSample = createActiveSample(path, index);
                const track = createTrack({
                    id: trackId,
                    name: 'Crumbs replacement',
                    kind: 'midi',
                    withoutDefaultDevice: true,
                });
                track.devices = [
                    {
                        id: deviceId,
                        name: 'Crumbs',
                        type: 'builtin-crumbs',
                        bypassed: false,
                        parameterValues: {},
                        deviceState: { version: 1, data: { mode: 'quick', activeSample } },
                    },
                ];
                data.arrangement.tracks.push(track);
                const active = data.arrangements?.find((row) => row.id === data.activeArrangementId);
                active?.tracks?.tracks.push(structuredClone(track));
                return data;
            });
        },
        { deviceId: DEVICE, trackId: TRACK }
    );

    async function open(index: number): Promise<void> {
        const data = inputs.at(index);
        if (!data) {
            throw new Error('Missing project fixture');
        }
        await page.evaluate(
            async ({ serializedData, deviceId, trackId }) => {
                const [{ applyImportedProjectData }, { executeAppAction }, { showDevicePanel }] = await Promise.all([
                    import('/src/modules/Project/useCases/projectPersistence/fileIO/applyImportedProjectData.ts'),
                    import('/src/modules/Command/useCases/index.ts'),
                    import('/src/modules/WorkspaceShell/useCases/index.ts'),
                ]);
                // Serialize the deep fixture so Playwright's typed evaluate argument stays shallow.
                const data: unknown = JSON.parse(serializedData);
                if (!(await applyImportedProjectData({ data, outgoingProject: 'discard' }))) {
                    throw new Error('Import refused');
                }
                await executeAppAction({ type: 'selectTrack', payload: { trackId } });
                showDevicePanel('builtin-crumbs', deviceId);
            },
            { serializedData: JSON.stringify(data), deviceId: DEVICE, trackId: TRACK }
        );
    }

    async function observe() {
        return page.evaluate(
            async ({ deviceId, trackId }) => {
                const [{ trackStore }, { captureOfflineDeviceSetup }] = await Promise.all([
                    import('/src/modules/Arrangement/stores/index.ts'),
                    import('/src/app/prepareOfflineDeviceSetup.ts'),
                ]);
                const device = trackStore.value?.tracks
                    .find((track) => track.id === trackId)
                    ?.devices.find((item) => item.id === deviceId);
                if (!device) {
                    throw new Error('Missing projected device');
                }
                const capture = captureOfflineDeviceSetup(device);
                if (capture.kind !== 'builtin-crumbs') {
                    throw new Error('Wrong offline capture');
                }
                return { path: capture.value?.filePath ?? null, state: device.deviceState };
            },
            { deviceId: DEVICE, trackId: TRACK }
        );
    }

    const panel = page.getByRole('region', { name: 'Crumbs controls' });
    // The sample's name and the mode tabs stand in the window's title row, outside the panel's region.
    const editor = page.getByRole('dialog', { name: 'Crumbs', exact: true });
    await open(0);
    await expect(editor.getByText('crumbs-a.wav', { exact: true })).toBeVisible();
    expect((await observe()).path).toBe('/crumbs-a.wav');
    await open(1);
    await expect(panel.getByText('Drop a sample to begin', { exact: true })).toBeVisible();
    expect((await observe()).path).toBeNull();
    await editor.getByRole('tab', { name: 'Slice', exact: true }).click();
    await expect(editor.getByRole('tab', { name: 'Slice', exact: true, selected: true })).toBeVisible();
    const savedKey = await page.evaluate(async () => {
        const [{ saveProject }, { projectStore }, { getProjectSnapshotKey }] = await Promise.all([
            import('/src/modules/Project/useCases/index.ts'),
            import('/src/modules/Project/stores/index.ts'),
            import('/src/modules/Project/useCases/projectPersistence/getProjectSnapshotKey.ts'),
        ]);
        const createdAt = projectStore.value?.createdAt;
        if (createdAt === undefined || !(await saveProject())) {
            throw new Error('Save refused');
        }
        return getProjectSnapshotKey(createdAt);
    });
    await open(0);
    await page.evaluate(
        async ({ savedKey, deviceId, trackId }) => {
            const [{ loadRecentProject }, { executeAppAction }, { showDevicePanel }] = await Promise.all([
                import('/src/modules/Project/useCases/index.ts'),
                import('/src/modules/Command/useCases/index.ts'),
                import('/src/modules/WorkspaceShell/useCases/index.ts'),
            ]);
            if ((await loadRecentProject(savedKey, { outgoingProject: 'discard' })) !== 'committed') {
                throw new Error('Reopen refused');
            }
            await executeAppAction({ type: 'selectTrack', payload: { trackId } });
            showDevicePanel('builtin-crumbs', deviceId);
        },
        { savedKey, deviceId: DEVICE, trackId: TRACK }
    );
    await expect(panel.getByText('Drop a sample to begin', { exact: true })).toBeVisible();
    await expect(editor.getByRole('tab', { name: 'Slice', exact: true, selected: true })).toBeVisible();
    expect(await observe()).toMatchObject({ path: null, state: { data: { mode: 'slice', activeSample: null } } });
    await open(2);
    await expect(editor.getByText('crumbs-b.wav', { exact: true })).toBeVisible();
    expect(await observe()).toMatchObject({
        path: '/crumbs-b.wav',
        state: { data: { activeSample: { filePath: '/crumbs-b.wav' } } },
    });
});
