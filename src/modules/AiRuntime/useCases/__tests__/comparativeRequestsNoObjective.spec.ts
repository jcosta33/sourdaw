import { describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';

import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { getAgentApprovalView } from '../getAgentApprovalView';

import { registerComparativeRequestsHooks } from './comparativeRequestsFixture';
import { proposeLiteralCard } from './comparativeRequestsLiteralFixture';

const audio = vi.hoisted(() => ({
    renderTrackSubgraphOffline: vi.fn(),
    renderOffline: vi.fn(),
    renderOfflineInput: vi.fn(),
    updateDeviceParam: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    ...audio,
}));
vi.mock('../llmOrchestration/inference', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../llmOrchestration/inference')>()),
    generateToolPlanningOutcome: vi.fn(async () => {
        throw new Error('Unscripted comparison provider request.');
    }),
}));

registerComparativeRequestsHooks(audio);

describe('a request that states no objective confirms without a measured preview', () => {
    const drums = () => trackStore.value?.tracks.find((track) => track.id === 'drums');

    it.each([
        {
            name: 'an exact gain figure',
            runId: 'confirmable-gain',
            prompt: 'Set Drums to -6 dB',
            commands: [{ name: 'setTrackGain', arguments: { trackId: 'drums', gainDb: -6 } }],
            landed: () => expect(drums()?.gain).toBeCloseTo(10 ** (-6 / 20), 4),
        },
        {
            name: 'a rename',
            runId: 'confirmable-rename',
            prompt: 'Rename Drums to Lead',
            commands: [{ name: 'renameTrack', arguments: { trackId: 'drums', name: 'Lead' } }],
            landed: () => expect(drums()?.name).toBe('Lead'),
        },
    ])('executes $name on Confirm and writes nothing before it', async ({ prompt, runId, commands, landed }) => {
        const before = structuredClone(trackStore.value);
        const card = await proposeLiteralCard({ prompt, runId, commands });
        expect(trackStore.value).toEqual(before);
        expect(getAgentApprovalView({ confirmationId: card.confirmationId })?.canConfirm).toBe(true);
        expect(await confirmPendingChatActions({ confirmationId: card.confirmationId })).toEqual({
            status: 'executed',
        });
        landed();
        expect(audio.renderTrackSubgraphOffline).not.toHaveBeenCalled();
    });

    it('executes a literal mute on Confirm without a measured preview', async () => {
        const card = await proposeLiteralCard({
            prompt: 'Mute Drums',
            runId: 'confirmable-mute',
            commands: [{ name: 'muteTrack', arguments: { trackId: 'drums', muted: true } }],
        });
        expect(drums()?.muted).toBe(false);
        expect(getAgentApprovalView({ confirmationId: card.confirmationId })?.canConfirm).toBe(true);
        expect(await confirmPendingChatActions({ confirmationId: card.confirmationId })).toEqual({
            status: 'executed',
        });
        expect(drums()?.muted).toBe(true);
    });
});
