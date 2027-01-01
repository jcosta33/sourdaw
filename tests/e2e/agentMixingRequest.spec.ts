import { type Page } from '@playwright/test';

import { admitLoopbackProvider } from './admitLoopbackProvider';
import { expectBoundaryFit, expectProductStart } from './agentMixingAuditionEvidence';
import { installAuditionHandoffControl } from './agentMixingAuditionHandoffControl';
import { installOutputProbe } from './agentMixingAuditionProbe';
import { fixtureState, projectTruth, seedMixingFixture } from './agentMixingRequestFixture';
import { expect, test } from './e2eTest';
import { launch_new_project, select_dock_tab, setupWorkspace } from './e2eUtils';
import { startScriptedToolProvider } from './scriptedToolProvider';

const PROMPT = 'Match Drums loudness to Bass over Chorus';

/**
 * Wait until the looping programme is in the first half of a pass that is already sounding, and
 * return the audio frame of that pass's seam. A scheduled pass is one buffer source per clip, which
 * no main-thread stall interrupts. Only the seam needs the main-thread scheduler again: when a
 * stall outlasts its look-ahead there, the next pass starts at the first late tick and the
 * programme is silent until then under the scheduler's late policy. An action taken here keeps a
 * programme window read just after it inside audio that is already scheduled.
 */
async function awaitSoundingPassFirstHalf(page: Page): Promise<number> {
    return page.evaluate(async () => {
        const transport: typeof import('../../src/modules/Transport/stores') =
            await import('/src/modules/Transport/stores/index.ts');
        const audio: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        const sampleRate = audio.readAudioEngine().context.sampleRate;
        const deadline = performance.now() + 10_000;
        for (;;) {
            const state = transport.transportStore.value;
            if (!state?.isPlaying || !state.isLooping || state.loopEnd <= state.loopStart) {
                throw new Error('The programme must be looping while it is measured.');
            }
            // The scheduler's committed anchor: a beat and the audio instant it is for.
            const { beat, audioTimeSeconds } = transport.playheadClockRef;
            if (beat >= state.loopStart && beat < (state.loopStart + state.loopEnd) / 2) {
                const secondsToSeam = ((state.loopEnd - beat) * 60) / state.tempo;
                return Math.round((audioTimeSeconds + secondsToSeam) * sampleRate);
            }
            if (performance.now() > deadline) {
                throw new Error('The looping programme never reached the first half of a pass.');
            }
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
    });
}

test('auditions one genuine retained measured request before Confirm without project or PCM mutation', async ({
    page,
}) => {
    test.setTimeout(240_000);
    await setupWorkspace(page, { clearLocalStorage: false });
    await launch_new_project(page);
    const subjects = await seedMixingFixture(page);
    const initialFixture = await fixtureState(page, subjects);
    const initialPcm = (await projectTruth(page)).pcm;
    expect(initialFixture.levels).toEqual([0, 0]);
    expect(initialFixture.tracks.map((track) => track.gain)).toEqual([0.8, 0.4]);
    // New-project clear deliberately leaves session Undo unowned. Open the
    // actual saved project before measured work, through normal reconciliation.
    expect(
        await page.evaluate(async () => {
            const project: typeof import('../../src/modules/Project/useCases') =
                await import('/src/modules/Project/useCases/index.ts');
            return project.saveProject();
        })
    ).toBe(true);
    await page.reload();
    await expect
        .poll(
            () =>
                page.evaluate(async () => {
                    const stores: typeof import('../../src/modules/Project/stores') =
                        await import('/src/modules/Project/stores/index.ts');
                    const project: typeof import('../../src/modules/Project/useCases') =
                        await import('/src/modules/Project/useCases/index.ts');
                    const state = stores.projectStore.value;
                    return {
                        projectId: state?.projectId,
                        initialized: state?.initialized,
                        loading: state?.loading,
                        owner: project.getDurableProjectOwnerId(),
                    };
                }),
            { timeout: 30_000 }
        )
        .toEqual({
            projectId: initialFixture.projectId,
            initialized: true,
            loading: false,
            owner: initialFixture.projectId,
        });
    expect(await fixtureState(page, subjects)).toEqual(initialFixture);
    expect((await projectTruth(page)).pcm).toEqual(initialPcm);
    const initialOpen = await page.evaluate(async () => {
        const project: typeof import('../../src/modules/Project/stores') =
            await import('/src/modules/Project/stores/index.ts');
        const command: typeof import('../../src/modules/Command/stores') =
            await import('/src/modules/Command/stores/index.ts');
        const crdt: typeof import('../../src/modules/CrdtDocument/useCases') =
            await import('/src/modules/CrdtDocument/useCases/index.ts');
        const rendering: typeof import('../../src/modules/AudioRendering/useCases') =
            await import('/src/modules/AudioRendering/useCases/index.ts');
        return {
            project: project.projectStore.value,
            undo: command.undoHistoryStore.value,
            mirror: window.sessionStorage.getItem('sourdaw-undo-session'),
            witness: crdt.captureDurableDocumentWitness(),
            retained: rendering.getAgentMeasurementArtifacts().length,
        };
    });
    expect(initialOpen.retained).toBe(0);
    await test.info().attach('initial-normally-opened-project', {
        body: JSON.stringify(initialOpen),
        contentType: 'application/json',
    });
    const egress: string[] = [];
    page.on('request', (request) => {
        if (request.method() !== 'POST') {
            return;
        }
        const contentType = request.headers()['content-type'] ?? '';
        if (/audio|octet-stream|multipart/i.test(contentType)) {
            egress.push(`${request.url()} ${contentType}`);
        }
    });
    const provider = await startScriptedToolProvider((_request, turn) => {
        if (turn === 0) {
            return [
                {
                    id: 'audition-preview',
                    name: 'analysis_measure',
                    arguments: {
                        subject: 'preview',
                        scope: { kind: 'tracks', ids: [subjects.drumsId, subjects.bassId] },
                        range: { sectionId: subjects.sectionId },
                        proposal: {
                            schemaVersion: 1,
                            items: [
                                {
                                    id: 'gain-1',
                                    name: 'setDeviceParameter',
                                    arguments: { paramId: 'gain-level', value: 20 * Math.log10(0.5) + 1 },
                                    selector: {
                                        targetArgument: 'deviceId',
                                        entity: 'device',
                                        where: { name: 'Gain', type: 'builtin-gain', trackId: subjects.drumsId },
                                        excludeIds: [subjects.trimId],
                                        quantity: { unit: 'targets', exactly: 1 },
                                    },
                                },
                                {
                                    id: 'gain-2',
                                    name: 'setDeviceParameter',
                                    arguments: { paramId: 'gain-level', value: -1 },
                                    selector: {
                                        targetArgument: 'deviceId',
                                        entity: 'device',
                                        where: { name: 'Gain', type: 'builtin-gain', trackId: subjects.drumsId },
                                        excludeIds: [subjects.deviceId],
                                        quantity: { unit: 'targets', exactly: 1 },
                                    },
                                },
                            ],
                        },
                    },
                },
            ];
        }
        expect(turn).toBe(1);
        return [
            {
                id: 'audition-proposal',
                name: 'command_batch_propose',
                arguments: {
                    commands: [],
                    compiledCallIds: ['audition-preview'],
                    plan: {
                        semantic: { classification: 'complex', uncertainty: [] },
                        objective: PROMPT,
                        constraints: ['Require compatible measured proof.'],
                        scope: {
                            targetIds: [subjects.deviceId, subjects.trimId, 'gain-level', subjects.drumsId],
                            targetRanges: [],
                            protectedTargetIds: [],
                            protectedRanges: [],
                        },
                        capabilityIds: [],
                        assetIds: [],
                        alternatives: [],
                        validationStrategy: ['Verify the actual measured preview.'],
                        stoppingConditions: ['Do not apply without measured proof.'],
                    },
                },
            },
        ];
    });
    const failureState: { baselineFailure: boolean } = { baselineFailure: false };
    const cleanupAfterFailure = async (cleanup: () => Promise<unknown>) => {
        try {
            await cleanup();
        } catch (error) {
            if (!failureState.baselineFailure) {
                throw error;
            }
        }
    };
    const attachFailureReceipt = async (error: unknown): Promise<void> => {
        try {
            const receipt = await page.evaluate(() => window.measuredAuditionProbe?.failureReceipt());
            if (receipt !== null && receipt !== undefined) {
                await test.info().attach('measured-audition-baseline-failure.json', {
                    contentType: 'application/json',
                    body: JSON.stringify({ receipt, error: String(error) }),
                });
            }
        } catch {
            test.info().annotations.push({
                type: 'audition-receipt',
                description: 'Failure receipt extraction or attachment was unavailable.',
            });
        }
    };
    try {
        await admitLoopbackProvider(page, provider);
        await page.getByTestId('transport-metronome').click();
        await page.getByTestId('transport-play').click();
        await expect
            .poll(() =>
                page.evaluate(async () => {
                    const transport: typeof import('../../src/modules/Transport/stores') =
                        await import('/src/modules/Transport/stores/index.ts');
                    return transport.transportStore.value?.isPlaying && transport.playheadPositionRef.current > 0;
                })
            )
            .toBe(true);
        const beforeRequest = await projectTruth(page);
        await page.getByTestId('prompt-input').fill(PROMPT);
        await page.getByTestId('prompt-input').press('Enter');
        await expect(page.getByText('Changes awaiting review', { exact: true })).toBeVisible({ timeout: 45_000 });
        await page.getByRole('button', { name: 'Review in Agent' }).click();
        const confirm = page.getByRole('button', { name: 'Confirm agent actions' });
        await expect(confirm).toBeVisible();
        await expect(confirm).toBeEnabled();
        await expect(page.getByRole('button', { name: 'Re-preview agent actions', exact: true })).toBeDisabled();
        expect(await projectTruth(page)).toEqual(beforeRequest);
        const comparison = page.getByRole('region', { name: 'Measured audio comparison' });
        await expect(comparison).toHaveCount(1);
        await expect(comparison.getByRole('button', { name: 'Baseline', exact: true })).toBeEnabled();
        const current = await page.evaluate(async () => {
            const stores: typeof import('../../src/modules/AiRuntime/stores') =
                await import('/src/modules/AiRuntime/stores/index.ts');
            const current = stores.pendingActionConfirmationStore.value?.confirmations.findLast(
                (entry) => entry.status === 'proposed'
            );
            if (current === undefined) {
                throw new Error('Missing real retained measured confirmation.');
            }
            const preview = current.approvalSnapshot.measuredPreview;
            const provenance = preview?.provenance;
            if (
                provenance === undefined ||
                provenance.origin !== 'planner' ||
                provenance.callId !== 'audition-preview' ||
                provenance.runId !== current.runId
            ) {
                throw new Error('The confirmation does not retain the planner-measured preview proof.');
            }
            const receipts = stores.agentRunStore.value?.runs.find((run) => run.runId === current.runId)?.plan
                ?.applicationToolReceipts;
            const receipt = receipts?.find(
                (entry) =>
                    entry.status === 'success' &&
                    entry.toolName === 'analysis.measure' &&
                    entry.callId === provenance.callId &&
                    entry.turn === provenance.turn
            );
            if (receipt === undefined || receipt.origin !== undefined) {
                throw new Error('The retained preview proof is not the planner measurement receipt.');
            }
            if (
                receipts?.some(
                    (entry) => entry.toolName === 'analysis.measure' && entry.origin === 'application-verification'
                )
            ) {
                throw new Error('The retained planner preview was re-measured as an application verification.');
            }
            return { id: current.id };
        });
        expect(await projectTruth(page)).toEqual(beforeRequest);
        await installOutputProbe(page, current.id);
        const beforeAudition = await projectTruth(page);
        expect(beforeAudition).toEqual(beforeRequest);
        await expect(comparison.getByRole('button', { name: 'Baseline', exact: true })).toBeEnabled();
        const clockBefore = await page.evaluate(async () => {
            const transport: typeof import('../../src/modules/Transport/stores') =
                await import('/src/modules/Transport/stores/index.ts');
            return { beat: transport.playheadPositionRef.current, wraps: transport.playheadWrapCountRef.current };
        });
        try {
            for (const [passIndex, side] of (['Baseline', 'Proposal', 'Baseline'] as const).entries()) {
                try {
                    // A source the main thread starts late must still be measured from where it sounds.
                    const injectedLag = passIndex === 2 ? 1500 : 0;
                    await page.evaluate((lag) => {
                        window.__auditionStartLagFrames = lag;
                    }, injectedLag);
                    const seamFrame = await awaitSoundingPassFirstHalf(page);
                    const armedSide: 'baseline' | 'preview' = side === 'Baseline' ? 'baseline' : 'preview';
                    await page.evaluate(async (armedSide: 'baseline' | 'preview') => {
                        window.measuredAuditionProbe?.reset();
                        await window.measuredAuditionProbe?.armOnset(armedSide);
                    }, armedSide);
                    await comparison.getByRole('button', { name: side, exact: true }).click();
                    await expect(comparison.getByRole('status')).toHaveText(
                        side === 'Baseline' ? 'Playing baseline' : 'Playing proposal'
                    );
                    await expect
                        .poll(() => page.evaluate(() => window.measuredAuditionProbe?.residual().status))
                        .toMatch(/^(dated|refused)$/);
                    const observed = await page.evaluate(() => {
                        const probe = window.measuredAuditionProbe;
                        return { reference: probe?.residual(), starts: probe?.starts };
                    });
                    if (observed.reference?.status !== 'dated') {
                        throw new Error(`Audition PCM date refused. ${JSON.stringify(observed.reference)}`);
                    }
                    const result = observed.reference.result;
                    expect(observed.starts).toHaveLength(1);
                    expectProductStart(observed.starts?.[0], side === 'Baseline' ? 'baseline' : 'preview');
                    expect(result.outputEnergy).toBeGreaterThan(0);
                    // The programme window was read inside the pass already scheduled before the click.
                    expect(result.windowEndFrame).toBeLessThanOrEqual(seamFrame);
                    expect(result.upstreamEnergy).toBeGreaterThan(0);
                    expect(result.residual).toBeLessThan(0.00001);
                    expect(result.bestShift).toBe(0);
                    if (passIndex === 2) {
                        await expect
                            .poll(async () =>
                                page.evaluate((origin) => {
                                    const controls = window.measuredAuditionProbe?.boundaryControls(origin);
                                    return (
                                        controls !== undefined &&
                                        Object.values(controls).every((item) => item.status !== 'pending')
                                    );
                                }, result.audioFrame)
                            )
                            .toBe(true);
                        const controls = await page.evaluate(
                            (origin) => window.measuredAuditionProbe?.boundaryControls(origin),
                            result.audioFrame
                        );
                        const upper = expectBoundaryFit(controls?.upper, result.audioFrame);
                        expectBoundaryFit(controls?.earliest, result.audioFrame);
                        expect(upper.prefix).toEqual([result.audioFrame + 1, result.audioFrame + 257]);
                        if (controls?.outside.status !== 'refused') {
                            throw new Error(`Outside boundary was not refused: ${JSON.stringify(controls?.outside)}`);
                        }
                        expect(controls.outside.reason).toBe('the dated prefix conflicts with the immediate start');
                    }
                    expect(
                        result.startLagFrames,
                        `the source sounded ${injectedLag} frames after the product's start call`
                    ).toBeGreaterThanOrEqual(injectedLag);
                    expect(await projectTruth(page)).toEqual(beforeAudition);
                } catch (error) {
                    if (side === 'Baseline') {
                        failureState.baselineFailure = true;
                        await attachFailureReceipt(error);
                    }
                    throw error;
                }
            }
        } finally {
            await cleanupAfterFailure(() =>
                page.evaluate(() => {
                    window.__auditionStartLagFrames = 0;
                })
            );
        }
        const groups = comparison.locator('..').getByRole('checkbox', { name: /^Include group / });
        await expect(groups).toHaveCount(2);
        await groups.nth(1).uncheck();
        await expect(comparison.getByRole('button', { name: 'Proposal', exact: true })).toBeDisabled();
        await expect(comparison.getByRole('status')).toHaveText('Stopped');
        await groups.nth(1).check();
        await expect(comparison.getByRole('button', { name: 'Baseline', exact: true })).toBeEnabled();
        await expect(comparison.getByRole('status')).toHaveText('Stopped');
        // Resume is genuinely invoked in the click, but its completion is held.
        // This observes the gate cut before the actual invocation and real software silence
        // while upstream programme/metronome continue, then cancels by selection.
        const heldSeamFrame = await awaitSoundingPassFirstHalf(page);
        await page.evaluate(async () => {
            await window.measuredAuditionProbe?.holdResume();
            window.measuredAuditionProbe?.reset();
        });
        await comparison.getByRole('button', { name: 'Baseline', exact: true }).click();
        await expect(comparison.getByRole('status')).toHaveText('Preparing comparison…');
        await expect
            .poll(() =>
                page.evaluate(() => {
                    const probe = window.measuredAuditionProbe;
                    if (probe === undefined) {
                        return 0;
                    }
                    const frame = probe.resumeFrame();
                    if (frame === null) {
                        return 0;
                    }
                    return probe.blocks.filter((block) => block.frame >= frame).length;
                })
            )
            .toBeGreaterThanOrEqual(8);
        const pending = await page.evaluate(() => ({
            frame: window.measuredAuditionProbe?.resumeFrame(),
            cuts: window.measuredAuditionProbe?.gateCuts(),
            resumeCalls: window.measuredAuditionProbe?.resumeCalls(),
            starts: window.measuredAuditionProbe?.starts.length,
            blocks: window.measuredAuditionProbe?.blocks
                .filter((block) => block.frame >= (window.measuredAuditionProbe?.resumeFrame() ?? Infinity))
                .slice(0, 8)
                .map((block) => ({
                    frame: block.frame,
                    // With the programme cut and no source started, nothing feeds the listening
                    // output, so its tap input carries zero channels: silence, read as a 0 peak.
                    // https://webaudio.github.io/web-audio-api/#dom-audioworkletprocesscallback-inputs
                    selected: Math.max(0, ...block.selected.map(Math.abs)),
                    upstream: block.upstream.reduce((sum, x) => sum + x * x, 0),
                })),
        }));
        await test.info().attach('first-resumed-programme-gate', {
            body: JSON.stringify(pending),
            contentType: 'application/json',
        });
        // The gate is the programme's edge into the listening output. A disconnect is a control
        // message the rendering loop runs before the next quantum it renders, so one made while the
        // context is still suspended on the resume frame closes that frame's first sample:
        // https://webaudio.github.io/web-audio-api/#rendering-loop
        const firstResume = pending.resumeCalls?.[0];
        const cut = pending.cuts?.[0];
        if (firstResume === undefined || cut === undefined) {
            throw new Error('Missing actual gate/resume calls.');
        }
        expect(cut.toPreviewOutput).toBe(true);
        expect(cut.time).toBe(firstResume.time);
        expect(cut.calledAt).toBeLessThan(firstResume.calledAt);
        expect(cut.stack).toContain('beginExclusiveAudioPreviewIntent');
        expect(firstResume.stack).toContain('prepareSource');
        expect(pending.starts).toBe(0);
        expect(pending.blocks?.map((block) => block.frame)).toEqual(
            Array.from({ length: 8 }, (_, index) => firstResume.frame + index * 128)
        );
        expect(pending.blocks?.every((block) => block.selected === 0)).toBe(true);
        expect(firstResume.frame + 8 * 128).toBeLessThanOrEqual(heldSeamFrame);
        expect(pending.blocks?.every((block) => block.upstream > 0)).toBe(true);
        await groups.nth(1).uncheck();
        await expect(comparison.getByRole('status')).toHaveText('Stopped');
        await page.evaluate(() => window.measuredAuditionProbe?.releaseResume());
        await groups.nth(1).check();
        await expect(comparison.getByRole('status')).toHaveText('Stopped');
        expect(await page.evaluate(() => window.measuredAuditionProbe?.starts.length)).toBe(0);
        const clockAfter = await page.evaluate(async () => {
            const transport: typeof import('../../src/modules/Transport/stores') =
                await import('/src/modules/Transport/stores/index.ts');
            return {
                beat: transport.playheadPositionRef.current,
                wraps: transport.playheadWrapCountRef.current,
                playing: transport.transportStore.value?.isPlaying,
            };
        });
        expect(clockAfter.playing).toBe(true);
        expect(clockAfter.wraps * 4 + clockAfter.beat).toBeGreaterThan(clockBefore.wraps * 4 + clockBefore.beat);
        expect(await projectTruth(page)).toEqual(beforeAudition);
        await page.evaluate(() => window.measuredAuditionProbe?.close());
        const handoff = await installAuditionHandoffControl(page);
        try {
            const workspaceComparison = page
                .getByTestId('agent-workspace')
                .getByRole('region', { name: 'Measured audio comparison' });
            const chat = page.getByRole('log', { name: 'Chat conversation' });
            const chatComparison = chat.getByRole('region', { name: 'Measured audio comparison' });
            await expect(chat).toHaveCount(0);
            await page.getByTestId('toggle-chat').click();
            await expect(chat).toBeVisible();
            for (const surface of [workspaceComparison, chatComparison]) {
                await expect(surface).toHaveCount(1);
                await expect(surface).toHaveAttribute('data-confirmation-id', current.id);
                await expect(surface.getByRole('button', { name: 'Baseline', exact: true })).toBeEnabled();
                await expect(surface.getByRole('button', { name: 'Proposal', exact: true })).toBeEnabled();
            }
            await workspaceComparison.getByRole('button', { name: 'Proposal', exact: true }).click();
            await expect(workspaceComparison.getByRole('status')).toHaveText('Playing proposal');
            const workspaceSource = [{ id: 0, side: 'preview', stopCalls: 0, ended: false }];
            expect(await handoff.evaluate((control) => control.snapshot())).toEqual(workspaceSource);

            await page.getByTestId('toggle-chat').click();
            await expect(chat).toHaveCount(0);
            await expect(chatComparison).toHaveCount(0);
            await expect(workspaceComparison.getByRole('status')).toHaveText('Playing proposal');
            expect(await handoff.evaluate((control) => control.snapshot())).toEqual(workspaceSource);

            await page.getByTestId('toggle-chat').click();
            await expect(chatComparison).toHaveAttribute('data-confirmation-id', current.id);
            await chatComparison.getByRole('button', { name: 'Baseline', exact: true }).click();
            await expect(chatComparison.getByRole('status')).toHaveText('Playing baseline');
            await expect(workspaceComparison.getByRole('status')).toHaveText('Playing baseline');
            await expect
                .poll(() => handoff.evaluate((control) => control.snapshot()))
                .toEqual([
                    { id: 0, side: 'preview', stopCalls: 1, ended: true },
                    { id: 1, side: 'baseline', stopCalls: 0, ended: false },
                ]);

            await page.getByTestId('toggle-chat').click();
            await expect(chat).toHaveCount(0);
            await expect(chatComparison).toHaveCount(0);
            await expect(workspaceComparison.getByRole('status')).toHaveText('Stopped');
            await expect
                .poll(() => handoff.evaluate((control) => control.snapshot()))
                .toEqual([
                    { id: 0, side: 'preview', stopCalls: 1, ended: true },
                    { id: 1, side: 'baseline', stopCalls: 1, ended: true },
                ]);

            expect(await projectTruth(page)).toEqual(beforeAudition);
            expect(
                await page.evaluate(async () => {
                    const transport: typeof import('../../src/modules/Transport/stores') =
                        await import('/src/modules/Transport/stores/index.ts');
                    return transport.transportStore.value?.isPlaying;
                })
            ).toBe(true);
            await test.info().attach('real-host-audition-handoff', {
                body: JSON.stringify({
                    confirmationId: current.id,
                    sources: await handoff.evaluate((control) => control.snapshot()),
                }),
                contentType: 'application/json',
            });
        } finally {
            try {
                await handoff.evaluate((control) => control.close());
            } finally {
                await handoff.dispose();
            }
        }
        await confirm.click();
        const levels = () =>
            page.evaluate(async ({ deviceId, trimId }) => {
                const arrangement: typeof import('../../src/modules/Arrangement/useCases') =
                    await import('/src/modules/Arrangement/useCases/index.ts');
                return [deviceId, trimId].map((id) => arrangement.getEligibleDeviceParameterValues(id)?.['gain-level']);
            }, subjects);
        await expect.poll(levels).toEqual([20 * Math.log10(0.5) + 1, -1]);
        expect((await projectTruth(page)).pcm).toEqual(beforeAudition.pcm);
        await page.getByTestId('transport-stop').click();
        await page.getByTestId('transport-undo').click();
        await expect.poll(levels).toEqual([0, 0]);
        await page.getByTestId('transport-redo').click();
        await expect.poll(levels).toEqual([20 * Math.log10(0.5) + 1, -1]);
        expect(
            await page.evaluate(async () => {
                const project: typeof import('../../src/modules/Project/useCases') =
                    await import('/src/modules/Project/useCases/index.ts');
                return project.saveProject();
            })
        ).toBe(true);
        await page.reload();
        await expect(page.getByTestId('transport-play')).toBeVisible({ timeout: 45_000 });
        await expect.poll(levels).toEqual([20 * Math.log10(0.5) + 1, -1]);
        expect((await projectTruth(page)).pcm).toEqual(beforeAudition.pcm);
        const afterReload = await page.evaluate(async () => {
            const rendering: typeof import('../../src/modules/AudioRendering/useCases') =
                await import('/src/modules/AudioRendering/useCases/index.ts');
            const transport: typeof import('../../src/modules/Transport/stores') =
                await import('/src/modules/Transport/stores/index.ts');
            return {
                retained: rendering.getAgentMeasurementArtifacts().length,
                playing: transport.transportStore.value?.isPlaying,
            };
        });
        expect(afterReload).toEqual({ retained: 0, playing: false });
        const agentTab = page.getByTestId('agent-tab-button');
        if ((await agentTab.count()) === 0) {
            await page.getByTestId('toggle-bottom-dock').click();
        }
        await select_dock_tab(page, 'Agent');
        const history = page.getByTestId('agent-workspace').getByRole('region', { name: 'Agent change history' });
        await expect(history).toBeVisible();
        const revert = history.getByRole('button', { name: /^Revert agent changes / });
        await expect(revert).toHaveCount(1);
        await expect(revert).toBeEnabled();
        await revert.click();
        await expect.poll(levels).toEqual([0, 0]);
        expect((await projectTruth(page)).pcm).toEqual(beforeAudition.pcm);
        expect(provider.failures).toEqual([]);
        expect(provider.requests).toHaveLength(2);
        expect(egress).toEqual([]);
        expect(JSON.stringify(provider.requests)).not.toMatch(
            /channelData|baselineIntegratedLoudness|previewIntegratedLoudness/
        );
    } finally {
        try {
            await cleanupAfterFailure(() =>
                test.info().attach('configured-provider-wire', {
                    body: JSON.stringify({ failures: provider.failures, requests: provider.requests }),
                    contentType: 'application/json',
                })
            );
        } finally {
            await cleanupAfterFailure(() => provider.close());
        }
    }
});
