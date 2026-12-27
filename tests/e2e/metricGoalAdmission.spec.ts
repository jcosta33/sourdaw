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

for (const entry of ['chat', 'prompt-bar'] as const) {
    test(`keeps the ${entry} constraint pending until its measured proof enables approval`, async ({ page }) => {
        test.setTimeout(180_000);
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
            const evidence = await page.evaluate(async () => {
                const runtime: typeof import('../../src/modules/AiRuntime/useCases') =
                    await import('/src/modules/AiRuntime/useCases/index.ts');
                const stores: typeof import('../../src/modules/AiRuntime/stores') =
                    await import('/src/modules/AiRuntime/stores/index.ts');
                const pending = stores.pendingActionConfirmationStore.value?.confirmations.findLast(
                    (candidate) => candidate.status === 'proposed'
                );
                if (pending === undefined) {
                    throw new Error('Missing the actual persisted verified constraint.');
                }
                return {
                    view: runtime.getAgentApprovalView({ confirmationId: pending.id }),
                    state: pending.approvalSnapshot.metricGoalState,
                    receipts: stores.agentRunStore.value?.runs.find((run) => run.runId === pending.runId)?.plan
                        ?.applicationToolReceipts,
                };
            });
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
