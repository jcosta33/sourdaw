import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { chooseProjectDirectory } from './chosenProjectDirectory';
import { expect, test } from './e2eTest';
import { launch_new_project_via_ui, open_browser_instrument, setupWorkspace } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';

async function readMasterStrip(page: Page) {
    return page.evaluate(async (entryPath) => {
        const { arrangement, audio }: typeof import('./persistedHydrationEntry') = await import(entryPath);
        const master = arrangement.trackStore.value?.tracks.find((track) => track.kind === 'master');
        return (
            master && {
                id: master.id,
                outputId: master.outputId,
                savedGain: master.gain,
                liveGain: audio.getTrackStrip(master.id)?.faderNode.gain.value ?? null,
            }
        );
    }, ENTRY);
}

async function readPadRoute(page: Page, toasterIndex: number, padIndex: number) {
    return page.evaluate(
        async ({ entryPath, toasterIndex, padIndex }) => {
            const { arrangement, audio, project, toaster, transport }: typeof import('./persistedHydrationEntry') =
                await import(entryPath);
            const tracks = arrangement.trackStore.value?.tracks ?? [];
            const master = tracks.find((track) => track.kind === 'master');
            const masterStrip = master && audio.getTrackStrip(master.id);
            const parents = tracks.filter((track) => track.devices.some((device) => device.type === 'toaster'));
            const parent = parents.at(toasterIndex);
            const device = parent?.devices.find((candidate) => candidate.type === 'toaster');
            const child =
                parent &&
                tracks.find((track) => {
                    const binding = audio.resolveToasterPadBinding(tracks, track.id);
                    return binding?.toasterParentTrackId === parent.id && binding.padIndex === padIndex;
                });
            const kit = device && toaster.toasterStore.value?.[device.id]?.kit;
            const pad = kit?.pads[padIndex];
            const parentStrip = parent && audio.getTrackStrip(parent.id);
            const childStrip = child && audio.getTrackStrip(child.id);
            const controls = parentStrip?.deviceNodes.find(
                (candidate) => candidate.deviceId === device?.id
            )?.toasterControls;
            const projectId = project.projectStore.value?.projectId;
            if (
                !projectId ||
                !master ||
                !masterStrip ||
                !parent ||
                !parentStrip ||
                !device ||
                !child ||
                !kit ||
                !pad ||
                !controls?.ready
            ) {
                return null;
            }
            return {
                projectId,
                parentId: parent.id,
                parentGain: parent.gain,
                liveParentGain: parentStrip.faderNode.gain.value,
                deviceId: device.id,
                childId: child.id,
                childOutputId: child.outputId,
                childGain: child.gain,
                liveChildGain: childStrip?.faderNode.gain.value ?? null,
                masterTrackGain: master.gain,
                liveMasterTrackGain: masterStrip.faderNode.gain.value,
                mainGain: (transport.transportStore.value?.masterGain ?? 0) / 100,
                storedDevice: device,
                wet: {
                    reverbMix: kit.reverbMix,
                    delayMix: kit.delayMix,
                    sendReverb: pad.sendReverb,
                    sendDelay: pad.sendDelay,
                },
                padName: pad.name,
                midiNote: pad.midiNote,
            };
        },
        { entryPath: ENTRY, toasterIndex, padIndex }
    );
}

async function requirePadRoute(page: Page, toasterIndex: number, padIndex: number) {
    await expect.poll(() => readPadRoute(page, toasterIndex, padIndex)).not.toBeNull();
    const route = await readPadRoute(page, toasterIndex, padIndex);
    if (!route) {
        throw new Error('The Toaster, worklet or saved pad track became unavailable');
    }
    expect(route.childOutputId).toBe(route.parentId);
    return route;
}

async function commitDryWitnessKit(page: Page, route: PadRoute, padIndex: number) {
    const { expected, committed } = await page.evaluate(
        async ({ entryPath, parentId, deviceId, padIndex }) => {
            const { arrangement, command, crdt }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            type Tracks = NonNullable<typeof arrangement.trackStore.value>;
            function readDeviceState() {
                return crdt
                    .getCrdtDoc<{ tracks: Tracks }>('root')
                    ?.tracks.tracks.find((track) => track.id === parentId)
                    ?.devices.find((device) => device.id === deviceId)?.deviceState;
            }

            const state = readDeviceState();
            const kit = state?.data.kit;
            if (!state || !kit || typeof kit !== 'object' || Array.isArray(kit) || !Array.isArray(kit.pads)) {
                throw new Error('Expected the committed factory kit for the Toaster routing witness');
            }
            const pad = kit.pads[padIndex];
            if (!pad || typeof pad !== 'object' || Array.isArray(pad)) {
                throw new Error('Expected the committed kit pad for the Toaster routing witness');
            }
            const pads = kit.pads.slice();
            pads[padIndex] = { ...pad, sendReverb: 0, sendDelay: 0 };
            const expected = {
                ...state,
                data: { ...state.data, kit: { ...kit, pads, reverbMix: 0, delayMix: 0 } },
            };
            await command.executeAppAction({ type: 'setDeviceState', payload: { deviceId, state: expected } });
            return { expected, committed: readDeviceState() };
        },
        { entryPath: ENTRY, parentId: route.parentId, deviceId: route.deviceId, padIndex }
    );
    expect(committed).toEqual(expected);
    return expected;
}

type PadRoute = Awaited<ReturnType<typeof requirePadRoute>>;
type StereoPeaks = [number, number];
type PadCapture = { sampleRate: number; baselinePeak: number; main: StereoPeaks; child: StereoPeaks };

declare global {
    var toasterPadCapture: Promise<PadCapture> | undefined;
}

async function captureAudition(page: Page, route: PadRoute) {
    const button = page.getByRole('button', { name: `Trigger ${route.padName}`, exact: true });
    await expect(button).toBeVisible();
    await button.evaluate(
        async (element, { entryPath, childId, parentId, deviceId }) => {
            const { audio }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            const { left, right } = audio.getMasterStereoAnalysers();
            const child = audio.getTrackStrip(childId);
            const device = audio
                .getTrackStrip(parentId)
                ?.deviceNodes.find((candidate) => candidate.deviceId === deviceId);
            const context = left.context;
            if (!(context instanceof AudioContext) || !child || !device?.toasterControls?.ready) {
                throw new Error('The Main or the routed Toaster child is unavailable');
            }
            const childInput = child.preFaderTap;
            await context.resume();

            // Wait for the mixer and mute node smoothing before arming the hit.
            const settled = context.currentTime + 0.15;
            while (context.currentTime < settled) {
                await new Promise(requestAnimationFrame);
            }

            const childSplitter = context.createChannelSplitter(2);
            childInput.connect(childSplitter);
            const sink = context.createGain();
            sink.gain.value = 0;
            sink.connect(context.destination);
            const attach = (source: AudioNode, channel = 0) => {
                const analyser = context.createAnalyser();
                analyser.fftSize = 32768;
                source.connect(analyser, channel);
                analyser.connect(sink);
                const samples = new Float32Array(analyser.fftSize);
                return {
                    peak: (frames: number) => {
                        analyser.getFloatTimeDomainData(samples);
                        return samples
                            .subarray(Math.max(0, samples.length - frames))
                            .reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0);
                    },
                    close: () => {
                        source.disconnect(analyser, channel);
                        analyser.disconnect(sink);
                    },
                };
            };
            const mainLeft = attach(left);
            const mainRight = attach(right);
            const childLeft = attach(childSplitter, 0);
            const childRight = attach(childSplitter, 1);
            const taps = [mainLeft, mainRight, childLeft, childRight];
            // Keep pre-trigger silence in the capture. Independent analysers
            // may read different render quanta at the same AudioContext time.
            const prerollFrames = Math.ceil(context.sampleRate * 0.03);
            const readBaseline = () => Math.max(...taps.map((tap) => tap.peak(prerollFrames)));
            // Unfilled analysers initially read zeros even if the last hit is still decaying.
            const primedThrough = context.currentTime + prerollFrames / context.sampleRate;
            const quietDeadline = primedThrough + 10;
            while (
                context.currentTime < quietDeadline &&
                (context.currentTime < primedThrough || readBaseline() >= 0.000001)
            ) {
                await new Promise(requestAnimationFrame);
            }
            globalThis.toasterPadCapture = new Promise((resolve) => {
                element.addEventListener(
                    'mousedown',
                    () => {
                        const baselinePeak = readBaseline();
                        const start = context.currentTime;
                        function read() {
                            if (context.currentTime < start + 0.42) {
                                requestAnimationFrame(read);
                                return;
                            }
                            const frames =
                                prerollFrames + Math.round((context.currentTime - start) * context.sampleRate);
                            const main: StereoPeaks = [mainLeft.peak(frames), mainRight.peak(frames)];
                            const childPcm: StereoPeaks = [childLeft.peak(frames), childRight.peak(frames)];
                            for (const tap of taps) {
                                tap.close();
                            }
                            childInput.disconnect(childSplitter);
                            sink.disconnect();
                            resolve({ sampleRate: context.sampleRate, baselinePeak, main, child: childPcm });
                        }
                        requestAnimationFrame(read);
                    },
                    { capture: true, once: true }
                );
            });
        },
        { entryPath: ENTRY, childId: route.childId, parentId: route.parentId, deviceId: route.deviceId }
    );
    await button.click();
    const capture = await page.evaluate(() => globalThis.toasterPadCapture);
    if (!capture) {
        throw new Error('The isolated pad PCM capture was not armed');
    }
    expect(capture.baselinePeak, 'The captured hit must start from silence on all taps').toBeLessThan(0.000001);
    return capture;
}

function expectDryTransfer(route: PadRoute, capture: PadCapture) {
    expect(route.liveChildGain, 'The routed child has a live fader').not.toBeNull();
    expect(route.liveChildGain).toBeCloseTo(route.childGain, 3);
    expect(route.liveParentGain).toBeCloseTo(route.parentGain, 3);
    expect(route.liveMasterTrackGain).toBeCloseTo(route.masterTrackGain, 3);
    expect(route.mainGain).toBeGreaterThan(0);
    const expectedTransfer = route.childGain * route.parentGain * route.masterTrackGain * route.mainGain;
    for (const [channel, childPeak] of capture.child.entries()) {
        expect(childPeak).toBeGreaterThan(0.002);
        expect(capture.main[channel]).toBeGreaterThan(0.002);
        expect(capture.main[channel] / childPeak).toBeCloseTo(expectedTransfer, 3);
    }
}

async function editMute(page: Page, trackId: string, muted: boolean) {
    await page.evaluate(
        async ({ entryPath, trackId, muted }) => {
            const { arrangement, command }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            const track = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
            if (!track) {
                throw new Error('Expected the project-owned pad track');
            }
            await command.executeAppAction({
                type: 'muteTrack',
                payload: { trackId, muted, expectedMuted: track.muted },
            });
        },
        { entryPath: ENTRY, trackId, muted }
    );
}

async function expectDryMute(page: Page, route: PadRoute) {
    await editMute(page, route.childId, true);
    const muted = await captureAudition(page, route);
    for (const [channel, childPeak] of muted.child.entries()) {
        expect(childPeak).toBeGreaterThan(0.002);
        expect(muted.main[channel]).toBeLessThan(0.000001);
    }
    await editMute(page, route.childId, false);
    return muted;
}

function expectSamePadRoute(current: PadRoute, fresh: PadRoute) {
    expect(current).toMatchObject({
        projectId: fresh.projectId,
        parentId: fresh.parentId,
        deviceId: fresh.deviceId,
        childId: fresh.childId,
        parentGain: fresh.parentGain,
        childGain: fresh.childGain,
        masterTrackGain: fresh.masterTrackGain,
        mainGain: fresh.mainGain,
        midiNote: fresh.midiNote,
    });
    expect(current.storedDevice).toEqual(fresh.storedDevice);
}

async function playAndStop(page: Page) {
    const play = page.getByTestId('transport-play');
    await expect(play).toHaveAttribute('aria-label', 'Play');
    await play.click();
    await expect(play).toHaveAttribute('aria-label', 'Pause');
    await page.getByTestId('transport-stop').click();
    await expect(play).toHaveAttribute('aria-label', 'Play');
}

async function saveAndReload(page: Page, projectId: string) {
    await chooseProjectDirectory(page);
    await page.getByRole('button', { name: 'Project menu', exact: true }).click();
    await page.getByRole('menuitem', { name: /^Save/ }).click();
    await expect(page.locator('[title="Unsaved changes"]')).toHaveCount(0);
    const headers = await page.evaluate(async (id) => {
        const root = await navigator.storage.getDirectory();
        const chosen = await root.getDirectoryHandle('chosen-project-directory');
        const projects = await chosen.getDirectoryHandle('projects');
        const directory = await projects.getDirectoryHandle(id);
        const headers = [];
        for await (const [name, handle] of directory as AsyncIterable<
            [string, FileSystemDirectoryHandle | FileSystemFileHandle]
        >) {
            if (name.endsWith('.sdaw') && 'getFile' in handle) {
                headers.push(await (await handle.getFile()).slice(0, 4).text());
            }
        }
        return headers;
    }, projectId);
    expect(headers).toContain('SDAW');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('group', { name: 'Playback controls' })).toBeVisible({ timeout: 45_000 });
}

async function openToaster(page: Page, route: { parentId: string; deviceId: string }) {
    const close = page.getByRole('button', { name: 'Close Toaster', exact: true });
    if (await close.isVisible()) {
        await close.click();
    }
    const row = page.getByRole('grid', { name: /Track list/i }).locator(`[data-track-id="${route.parentId}"]`);
    await expect(row).toBeVisible();
    // A drum folder's row: a click near its left edge lands on the fold arrow, so press its name.
    await row.locator('[data-track-menu-anchor] > span').first().click();
    const inspector = page.getByRole('button', { name: 'Toggle inspector' });
    if ((await inspector.getAttribute('aria-pressed')) !== 'true') {
        await inspector.click();
    }
    await page.getByTestId(`device-card-${route.deviceId}`).click();
    await expect(close).toBeVisible();
}

async function redoInsertion(page: Page, toasterIndex: number, padIndex: number) {
    const initial = await requirePadRoute(page, toasterIndex, padIndex);
    expect(initial.liveChildGain).not.toBeNull();
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => readPadRoute(page, toasterIndex, padIndex)).toBeNull();
    await page.getByRole('button', { name: 'Redo', exact: true }).click();
    const recreated = await requirePadRoute(page, toasterIndex, padIndex);
    expect(recreated).toMatchObject({
        childId: initial.childId,
        deviceId: initial.deviceId,
        liveChildGain: initial.liveChildGain,
    });
    await openToaster(page, recreated);
}

for (const { toasterIndex, kit, padIndex } of [
    { toasterIndex: 0, kit: 'World Grain', padIndex: 14 },
    { toasterIndex: 1, kit: 'Rye 909', padIndex: 14 },
]) {
    const placement = toasterIndex === 0 ? 'one device' : 'the second device';
    test(`${kit} preserves pad dry ownership and stereo Main level after reopen with ${placement}`, async ({
        page,
    }, testInfo) => {
        test.setTimeout(120_000);
        await setupWorkspace(page);
        await launch_new_project_via_ui(page);
        const master = await readMasterStrip(page);
        await testInfo.attach('Workspace-ready Master', {
            body: JSON.stringify(master),
            contentType: 'application/json',
        });
        expect(master).toMatchObject({ id: 'master', outputId: 'hw_out', savedGain: 0.8 });
        expect(
            master?.liveGain,
            'The workspace must expose its saved Master strip before Instruments or Play'
        ).not.toBeNull();
        expect(master?.liveGain).toBeCloseTo(0.8, 3);
        await open_browser_instrument({ page, instrument: 'Toaster' });
        if (toasterIndex === 0) {
            await redoInsertion(page, toasterIndex, padIndex);
        } else {
            await page.getByRole('button', { name: 'Close Toaster', exact: true }).click();
            await open_browser_instrument({ page, instrument: 'Toaster' });
        }
        await page.getByRole('button', { name: 'Kits', exact: true }).click();
        const kitPreset = page.getByRole('button', { name: `Load kit ${kit}`, exact: true });
        await kitPreset.click();
        await expect(kitPreset).toHaveAttribute('aria-pressed', 'true');

        const factory = await requirePadRoute(page, toasterIndex, padIndex);
        const dryKit = await commitDryWitnessKit(page, factory, padIndex);
        await expect
            .poll(async () => (await readPadRoute(page, toasterIndex, padIndex))?.wet)
            .toEqual({ reverbMix: 0, delayMix: 0, sendReverb: 0, sendDelay: 0 });
        const fresh = await requirePadRoute(page, toasterIndex, padIndex);
        expect(fresh.storedDevice.deviceState).toEqual(dryKit);
        expect(fresh.midiNote).toBe(50);
        const before = await captureAudition(page, fresh);
        await testInfo.attach('Fresh PCM witness', {
            body: JSON.stringify({ fresh, before }),
            contentType: 'application/json',
        });
        expectDryTransfer(fresh, before);
        const mutedBefore = await expectDryMute(page, fresh);
        expect((await requirePadRoute(page, toasterIndex, padIndex)).storedDevice).toEqual(fresh.storedDevice);

        await playAndStop(page);
        const afterPlay = await requirePadRoute(page, toasterIndex, padIndex);
        expectSamePadRoute(afterPlay, fresh);
        const afterFirstPlay = await captureAudition(page, afterPlay);
        expect(afterFirstPlay.sampleRate).toBe(before.sampleRate);
        expectDryTransfer(afterPlay, afterFirstPlay);

        await saveAndReload(page, fresh.projectId);
        const restored = await requirePadRoute(page, toasterIndex, padIndex);
        expectSamePadRoute(restored, fresh);
        await openToaster(page, restored);
        const after = await captureAudition(page, restored);
        await testInfo.attach('Reopened PCM witness', {
            body: JSON.stringify({ restored, after }),
            contentType: 'application/json',
        });
        expectDryTransfer(restored, after);
        expect(after.sampleRate).toBe(before.sampleRate);
        for (const [channel, peak] of after.main.entries()) {
            expect(peak / before.main[channel]).toBeCloseTo(1, 2);
        }
        const mutedAfter = await expectDryMute(page, restored);

        const { projectId, parentId, deviceId, childId, childGain, parentGain, masterTrackGain, mainGain } = fresh;
        const witness = {
            projectId,
            parentId,
            deviceId,
            childId,
            childGain,
            parentGain,
            masterTrackGain,
            mainGain,
            before,
            afterFirstPlay,
            after,
            mutedBefore,
            mutedAfter,
        };
        await testInfo.attach('Main routing witness', {
            body: JSON.stringify(witness, null, 2),
            contentType: 'application/json',
        });
        if (env.SOURDAW_TOASTER_ROUTING_EVIDENCE === '1') {
            console.log(JSON.stringify(witness));
        }
    });
}
