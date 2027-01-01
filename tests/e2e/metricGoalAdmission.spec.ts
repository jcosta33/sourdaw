import { type Page } from '@playwright/test';

import { admitLoopbackProvider } from './admitLoopbackProvider';
import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { startScriptedToolProvider } from './scriptedToolProvider';

const PROMPT = 'Match Drums loudness to Bass over Chorus';

async function projectTruth(page: Page) {
    return page.evaluate(async () => {
        const crdt: typeof import('../../src/modules/CrdtDocument/useCases') =
            await import('/src/modules/CrdtDocument/useCases/index.ts');
        const command: typeof import('../../src/modules/Command/stores') =
            await import('/src/modules/Command/stores/index.ts');
        const history: typeof import('../../src/modules/CrdtDocument/stores') =
            await import('/src/modules/CrdtDocument/stores/index.ts');
        const transport: typeof import('../../src/modules/Transport/stores') =
            await import('/src/modules/Transport/stores/index.ts');
        crdt.settlePendingProjectWritesAndCaptureRevision();
        return {
            revision: crdt.captureProjectRevision(),
            document: JSON.stringify(crdt.getCrdtDoc('root')),
            undo: JSON.stringify(command.undoHistoryStore.value),
            history: JSON.stringify(history.actionHistoryStore.value),
            transport: JSON.stringify(transport.transportStore.value),
        };
    });
}

async function approvalEvidence(page: Page, confirmationId?: string) {
    return page.evaluate(async (id) => {
        const runtime: typeof import('../../src/modules/AiRuntime/useCases') =
            await import('/src/modules/AiRuntime/useCases/index.ts');
        const stores: typeof import('../../src/modules/AiRuntime/stores') =
            await import('/src/modules/AiRuntime/stores/index.ts');
        const confirmations = stores.pendingActionConfirmationStore.value?.confirmations;
        let pending: NonNullable<typeof confirmations>[number] | undefined;
        if (id === undefined) {
            pending = confirmations?.findLast((candidate) => candidate.status === 'proposed');
        } else {
            pending = confirmations?.find((candidate) => candidate.id === id);
        }
        if (pending === undefined) {
            throw new Error('Missing the actual persisted verified constraint.');
        }
        return {
            id: pending.id,
            revision: pending.projectRevision,
            approvalRevision: pending.approvalSnapshot.agentApproval?.sourceRevision,
            preview: pending.approvalSnapshot.measuredPreview,
            view: runtime.getAgentApprovalView({ confirmationId: pending.id }),
            state: pending.approvalSnapshot.metricGoalState,
            receipts: stores.agentRunStore.value?.runs.find((run) => run.runId === pending.runId)?.plan
                ?.applicationToolReceipts,
        };
    }, confirmationId);
}

for (const scenario of ['chat', 'prompt-bar', 'chat-after-edit'] as const) {
    const entry = scenario === 'prompt-bar' ? 'prompt-bar' : 'chat';
    const staleApproval = scenario === 'chat-after-edit';
    const title = staleApproval
        ? 'requires fresh measured approval in Chat after an independent track rename'
        : `keeps the ${entry} constraint pending until its measured proof enables approval`;
    test(title, async ({ page }) => {
        // The stale case adds a second measured preview to the existing setup and approval phases.
        test.setTimeout(staleApproval ? 240_000 : 180_000);
        await setupWorkspace(page);
        await launch_new_project(page);
        const subjects = await page.evaluate(async () => {
            const command: typeof import('../../src/modules/Command/useCases') =
                await import('/src/modules/Command/useCases/index.ts');
            const audio: typeof import('../../src/modules/AudioEngine/useCases') =
                await import('/src/modules/AudioEngine/useCases/index.ts');
            const crdt: typeof import('../../src/modules/CrdtDocument/useCases') =
                await import('/src/modules/CrdtDocument/useCases/index.ts');
            const drumsId = crypto.randomUUID();
            const bassId = crypto.randomUUID();
            const deviceId = crypto.randomUUID();
            const sectionId = crypto.randomUUID();
            for (const [id, name, gain] of [
                [drumsId, 'Drums', 0.8],
                [bassId, 'Bass', 0.4],
            ] as const) {
                const payload: Parameters<typeof import('../../src/modules/Arrangement/useCases').addTrack>[0] & {
                    kind: 'audio';
                } = {
                    id,
                    name,
                    kind: 'audio',
                    gain,
                };
                await command.executeAppAction({ type: 'addTrack', payload });
                const rate = 48_000;
                const buffer = new AudioBuffer({ numberOfChannels: 2, sampleRate: rate, length: rate * 2 });
                for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
                    const samples = buffer.getChannelData(channel);
                    for (let frame = 0; frame < samples.length; frame++) {
                        samples[frame] = 0.2 * Math.sin((2 * Math.PI * 1000 * frame) / rate);
                    }
                }
                const audioBufferId = audio.cacheAudioBuffer({ buffer });
                await command.executeAppAction({
                    type: 'addClip',
                    payload: {
                        trackId: id,
                        name: `${name} sine`,
                        type: 'audio',
                        startBeat: 0,
                        endBeat: 4,
                        audioBufferId,
                    },
                });
            }
            await command.executeAppAction({
                type: 'addDevice',
                payload: { trackId: drumsId, deviceId, deviceType: 'builtin-gain' },
            });
            await command.executeAppAction({
                type: 'addSection',
                payload: { sectionId, name: 'Chorus', startBeat: 0, endBeat: 4 },
            });
            crdt.settlePendingProjectWritesAndCaptureRevision();
            return { drumsId, bassId, deviceId, sectionId };
        });
        const provider = await startScriptedToolProvider((_request, turn) => {
            expect(turn).toBe(0);
            return [
                {
                    id: 'metric-proposal',
                    name: 'command_batch_propose',
                    arguments: {
                        commands: [
                            {
                                name: 'setDeviceParameter',
                                arguments: {
                                    deviceId: subjects.deviceId,
                                    paramId: 'gain-level',
                                    value: 20 * Math.log10(0.5),
                                },
                            },
                        ],
                        constraints: {
                            constraints: [
                                {
                                    constraintId: 'loudness-not-raised-v1',
                                    clause: 'Keep Drums from getting louder',
                                    scope: { kind: 'tracks', trackIds: [subjects.drumsId] },
                                    protection: { kind: 'measured' },
                                },
                            ],
                            unsupported: [],
                        },
                        plan: {
                            semantic: { classification: 'complex', uncertainty: [] },
                            objective: PROMPT,
                            constraints: ['Require compatible measured proof.'],
                            scope: {
                                // Raw parameter commands include the control and its materialized parent track.
                                targetIds: [subjects.deviceId, 'gain-level', subjects.drumsId],
                                targetRanges: [],
                                protectedTargetIds: [],
                                protectedRanges: [],
                            },
                            capabilityIds: [],
                            assetIds: [],
                            alternatives: [],
                            validationStrategy: ['Verify both current preview subjects.'],
                            stoppingConditions: ['Do not apply without compatible actual measurements.'],
                        },
                    },
                },
            ];
        });
        try {
            await admitLoopbackProvider(page, provider);
            const before = await projectTruth(page);
            if (entry === 'chat') {
                await page.getByTestId('toggle-chat').click();
                await page.getByRole('combobox', { name: 'Agent execution mode' }).selectOption('apply');
                await page.getByTestId('chat-composer-input').fill(PROMPT);
                await page.getByTestId('chat-composer-input').press('Enter');
            } else {
                await page.getByTestId('prompt-input').fill(PROMPT);
                await page.getByTestId('prompt-input').press('Enter');
                await expect(page.getByText('Changes awaiting review', { exact: true })).toBeVisible({
                    timeout: 45_000,
                });
                await page.getByRole('button', { name: 'Review in Agent' }).click();
            }
            const confirm = page.getByRole('button', {
                name: entry === 'chat' ? 'Confirm pending actions' : 'Confirm agent actions',
            });
            const repreview = page.getByRole('button', {
                name: entry === 'chat' ? 'Re-preview pending actions' : 'Re-preview agent actions',
                exact: true,
            });
            await expect(confirm).toBeVisible({ timeout: 45_000 });
            await expect(confirm).toBeDisabled();
            await expect(page.getByText('Objective verification: blocked', { exact: true })).toBeVisible();
            expect(provider.failures).toEqual([]);
            expect(provider.requests).toHaveLength(1);
            expect(await projectTruth(page)).toEqual(before);
            await expect(repreview).toBeEnabled();
            await repreview.click();
            await expect(page.getByText('Objective verification: verified', { exact: true })).toBeVisible({
                timeout: 60_000,
            });
            await expect(confirm).toBeEnabled();
            expect(await projectTruth(page)).toEqual(before);
            const evidence = await approvalEvidence(page);
            expect(evidence.view?.metricGoals).toMatchObject({
                status: 'verified',
                criteria: [{ unit: 'LUFS', tolerance: 0.5 }],
            });
            const criterion = evidence.view?.metricGoals.criteria[0];
            expect(criterion?.metricId).toBe('integratedLoudness');
            expect(criterion?.relation).toBe('no-increase');
            expect(criterion?.source).toEqual({
                kind: 'constraint',
                constraintId: 'loudness-not-raised-v1',
                clause: 'Keep Drums from getting louder',
            });
            expect(criterion?.targetIds).toEqual([subjects.drumsId]);
            expect(criterion?.referenceTargetIds).toEqual([]);
            expect(criterion?.range).toEqual({ sectionId: null, startBeat: 0, endBeat: 4 });
            expect(criterion?.observed).toHaveLength(1);
            expect(criterion?.baseline).toHaveLength(1);
            expect(criterion?.reference).toEqual([]);
            expect(Number.isFinite(criterion?.observed[0])).toBe(true);
            expect(Number.isFinite(criterion?.baseline[0])).toBe(true);
            expect(criterion?.observed[0]).toBeLessThan(criterion?.baseline[0] ?? 0);
            if (criterion === undefined) {
                throw new Error('The verified view must expose the actual measured criterion.');
            }
            await expect(page.getByText(criterion.criterionText, { exact: true })).toBeVisible();
            expect(evidence.state).toContain(subjects.drumsId);
            expect(evidence.state).toContain('loudness-not-raised-v1');
            expect(
                evidence.receipts?.some(
                    (receipt) =>
                        receipt.toolName === 'analysis.measure' &&
                        receipt.status === 'success' &&
                        receipt.origin === 'application-verification'
                )
            ).toBe(true);
            expect(provider.requests).toHaveLength(1);
            if (staleApproval) {
                const trackList = page.getByRole('grid', { name: 'Track list', exact: true });
                const bassRow = trackList.locator(`[data-track-id="${subjects.bassId}"]`);
                await bassRow.click({ button: 'right', position: { x: 8, y: 8 } });
                await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
                const editor = page.getByRole('textbox', { name: 'Rename Track', exact: true });
                await editor.fill('Bass renamed independently');
                await editor.press('Enter');
                await expect(editor).not.toBeVisible();
                await expect(bassRow).toContainText('Bass renamed independently');
                const afterRename = await projectTruth(page);
                expect(afterRename.revision).not.toBe(before.revision);
                expect(evidence.revision).toBe(before.revision);
                expect(evidence.preview?.revision).toBe(before.revision);

                await expect(confirm).toBeVisible();
                await expect(confirm).toBeDisabled();
                const stale = await approvalEvidence(page, evidence.id);
                expect(stale.view).toMatchObject({
                    canConfirm: false,
                    baseRevision: before.revision,
                    freshness: { status: 'stale', currentRevision: afterRename.revision },
                    rePreview: { available: true },
                });
                expect(stale.preview).toEqual(evidence.preview);
                expect(stale.state).toBe(evidence.state);
                expect(await projectTruth(page)).toEqual(afterRename);
                expect(provider.requests).toHaveLength(1);

                await expect(repreview).toBeEnabled();
                await repreview.click();
                await expect(page.getByText('Objective verification: verified', { exact: true })).toBeVisible({
                    timeout: 60_000,
                });
                await expect(confirm).toBeEnabled();
                const refreshed = await approvalEvidence(page);
                expect(refreshed.id).not.toBe(evidence.id);
                expect(refreshed.revision).toBe(afterRename.revision);
                expect(refreshed.approvalRevision).toBe(afterRename.revision);
                expect(refreshed.preview?.revision).toBe(afterRename.revision);
                expect(refreshed.preview).not.toEqual(evidence.preview);
                expect(refreshed.view).toMatchObject({
                    canConfirm: true,
                    supersedes: evidence.id,
                    baseRevision: afterRename.revision,
                    freshness: { status: 'current', currentRevision: afterRename.revision },
                    metricGoals: { status: 'verified', criteria: [{ status: 'verified', outcome: 'met' }] },
                });
                expect((await approvalEvidence(page, evidence.id)).view?.supersededBy).toBe(refreshed.id);
                expect(refreshed.state).not.toBe(evidence.state);
                expect(refreshed.state).toContain(JSON.stringify(afterRename.revision));
                const refreshedCriterion = refreshed.view?.metricGoals.criteria[0];
                if (refreshedCriterion === undefined) {
                    throw new Error('Missing the refreshed measured criterion.');
                }
                expect(refreshedCriterion).toMatchObject({
                    metricId: criterion.metricId,
                    source: criterion.source,
                    targetIds: criterion.targetIds,
                    range: criterion.range,
                    relation: criterion.relation,
                });
                expect(Number.isFinite(refreshedCriterion.observed[0])).toBe(true);
                expect(Number.isFinite(refreshedCriterion.baseline[0])).toBe(true);
                expect(refreshedCriterion.observed[0]).toBeLessThan(refreshedCriterion.baseline[0] ?? 0);
                await expect(page.getByText(refreshedCriterion.criterionText, { exact: true })).toBeVisible();
                expect(await projectTruth(page)).toEqual(afterRename);
                expect(provider.failures).toEqual([]);
                expect(provider.requests).toHaveLength(1);
                await test.info().attach('stale-approval-revisions', {
                    body: JSON.stringify({ before, afterRename, evidence, stale, refreshed }),
                    contentType: 'application/json',
                });
            }
            await confirm.click();
            await expect
                .poll(() =>
                    page.evaluate(async (deviceId) => {
                        const arrangement: typeof import('../../src/modules/Arrangement/useCases') =
                            await import('/src/modules/Arrangement/useCases/index.ts');
                        return arrangement.getEligibleDeviceParameterValues(deviceId)?.['gain-level'];
                    }, subjects.deviceId)
                )
                .toBe(20 * Math.log10(0.5));
            await page.getByTestId('transport-undo').click();
            await expect
                .poll(() =>
                    page.evaluate(async (deviceId) => {
                        const arrangement: typeof import('../../src/modules/Arrangement/useCases') =
                            await import('/src/modules/Arrangement/useCases/index.ts');
                        return arrangement.getEligibleDeviceParameterValues(deviceId)?.['gain-level'];
                    }, subjects.deviceId)
                )
                .toBe(0);
            if (staleApproval) {
                await expect(
                    page
                        .getByRole('grid', { name: 'Track list', exact: true })
                        .locator(`[data-track-id="${subjects.bassId}"]`)
                ).toContainText('Bass renamed independently');
            }
        } finally {
            const terminal = await page.evaluate(async () => {
                const stores: typeof import('../../src/modules/AiRuntime/stores') =
                    await import('/src/modules/AiRuntime/stores/index.ts');
                const chat: typeof import('../../src/modules/AiRuntime/stores/chatStore') =
                    await import('/src/modules/AiRuntime/stores/chatStore.ts');
                return {
                    messages: chat.chatStore.value?.messages.map((message) => ({
                        id: message.id,
                        role: message.role,
                        content: message.content,
                        error: message.error,
                        confirmationId: message.pendingActionConfirmationId,
                    })),
                    runs: stores.agentRunStore.value?.runs.map((run) => ({
                        runId: run.runId,
                        phase: run.phase,
                        errors: run.errors,
                        plan: run.plan?.summary,
                    })),
                    confirmations: stores.pendingActionConfirmationStore.value?.confirmations.map((confirmation) => ({
                        id: confirmation.id,
                        status: confirmation.status,
                        error: confirmation.error,
                        revision: confirmation.projectRevision,
                        approvalRevision: confirmation.approvalSnapshot.agentApproval?.sourceRevision,
                        previewRevision: confirmation.approvalSnapshot.measuredPreview?.revision,
                        supersedes: confirmation.supersedes,
                        supersededBy: confirmation.supersededBy,
                    })),
                };
            });
            await test
                .info()
                .attach('actual-agent-terminal', { body: JSON.stringify(terminal), contentType: 'application/json' });
            await test.info().attach('configured-provider-wire', {
                body: JSON.stringify({ failures: provider.failures, requests: provider.requests }),
                contentType: 'application/json',
            });
            await provider.close();
        }
    });
}
