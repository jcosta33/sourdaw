import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { type AppAction } from '#/utils/handlerContract';

import {
    applyInChat,
    confirmInChat,
    muteBass,
    setUpChangeLineThread,
    tearDownChangeLineThread,
    ThreadHarness,
    turnDownKeys,
} from './changeLineThreadFixture';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    setTrackGain: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackSoloGate: vi.fn(),
    resolveToasterPadBinding: () => null,
}));

vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    getAllSidechainRoutes: () => [],
}));

function lastEntryLabel(): string {
    return undoHistoryStore.value?.past.at(-1)?.label ?? '';
}

/** A gain change whose follow-up after the commit fails, which settles as committed with a warning. */
function failGainFollowUp(): void {
    const handlers = getArrangementHandlers();
    const failFollowUp = () => Promise.reject(new Error('Meter follow-up unavailable'));
    clearHandlerRegistry();
    registerHandlerMap({
        ...handlers,
        setTrackGain: {
            ...handlers.setTrackGain,
            execute: (action, context) => {
                const result = handlers.setTrackGain.execute(action, context);
                if (result instanceof Promise) {
                    throw new TypeError('Expected the track gain handler to execute synchronously');
                }
                if (result?.status !== 'written') {
                    return result;
                }
                return {
                    status: result.status,
                    reason: result.reason,
                    commitValidation: result.commitValidation,
                    postCommitEffect: result.postCommitEffect,
                    afterCommit: failFollowUp,
                    afterAmbiguousCommit: failFollowUp,
                };
            },
        },
    });
}

describe('chat change line', () => {
    beforeEach(setUpChangeLineThread);
    afterEach(tearDownChangeLineThread);

    it('says an applied change in place of the plain report, with its Undo', async () => {
        const message = await applyInChat([turnDownKeys]);
        const { container } = render(<ThreadHarness />);

        const line = screen.getByRole('group', { name: 'Change applied' });
        expect(within(line).getByText('Applied')).toBeInTheDocument();
        expect(within(line).getByTitle('Keys, Volume −4.2 dB')).toHaveTextContent('Keys, Volume −4.2 dB');
        expect(within(line).getByRole('button', { name: 'Undo Keys, Volume −4.2 dB' })).toBeInTheDocument();
        expect(message?.plainApplyReport).toBe(message?.content);
        expect(screen.queryByText(/Executed:/)).not.toBeInTheDocument();
        expect(container.textContent).not.toContain('track-');
    });

    it('claims Delete and Backspace on the line and its Undo key, and no other key', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);
        const line = screen.getByRole('group', { name: 'Change applied' });
        const undoKey = within(line).getByRole('button', { name: /^Undo/ });

        // A dispatch returns false once a listener has called preventDefault, which the window shortcuts heed.
        expect(fireEvent.keyDown(line, { key: 'Delete' })).toBe(false);
        expect(fireEvent.keyDown(line, { key: 'Backspace', metaKey: true })).toBe(false);
        expect(fireEvent.keyDown(undoKey, { key: 'Delete', shiftKey: true })).toBe(false);
        expect(fireEvent.keyDown(undoKey, { key: 'Backspace' })).toBe(false);
        expect(fireEvent.keyDown(line, { key: 'z', ctrlKey: true })).toBe(true);
        expect(fireEvent.keyDown(undoKey, { key: ' ' })).toBe(true);
        expect(fireEvent.keyDown(undoKey, { key: 'ArrowLeft' })).toBe(true);
    });

    it('draws a confirmed batch as an applied line with its Undo and no report', async () => {
        const { result, message } = await confirmInChat(turnDownKeys);
        render(<ThreadHarness />);

        expect(result).toMatchObject({ status: 'executed' });
        expect(message?.plainApplyReport).toBe(message?.content);
        const line = screen.getByRole('group', { name: 'Change applied' });
        expect(within(line).getByRole('button', { name: 'Undo Keys, Volume −4.2 dB' })).toBeInTheDocument();
        expect(screen.queryByText(/Executed after confirmation/)).not.toBeInTheDocument();
    });

    it.each<[string, AppAction, string]>([
        [
            'a pan to the left',
            { type: 'setTrackPan', payload: { trackId: 'track-keys', pan: -12, expectedPan: 0 } },
            'Keys, Pan L12',
        ],
        [
            'a pan to the right',
            { type: 'setTrackPan', payload: { trackId: 'track-keys', pan: 3, expectedPan: 0 } },
            'Keys, Pan R3',
        ],
        [
            'a pan to the centre',
            { type: 'setTrackPan', payload: { trackId: 'track-lead', pan: 0, expectedPan: 20 } },
            'Lead, Pan C',
        ],
        ['a mute', muteBass, 'Bass, Muted'],
        [
            'an unmute',
            { type: 'muteTrack', payload: { trackId: 'track-drums', muted: false, expectedMuted: true } },
            'Drums, Unmuted',
        ],
        [
            'a solo',
            { type: 'soloTrack', payload: { trackId: 'track-bass', soloed: true, expectedSoloed: false } },
            'Bass, Soloed',
        ],
        [
            'a solo released',
            { type: 'soloTrack', payload: { trackId: 'track-drums', soloed: false, expectedSoloed: true } },
            'Drums, Solo off',
        ],
    ])('names %s by its track and value', async (_form, action, summary) => {
        await applyInChat([action]);
        render(<ThreadHarness />);

        expect(screen.getByRole('button', { name: `Undo ${summary}` })).toBeInTheDocument();
    });

    it('names another change to a track by track and label, and keeps its report', async () => {
        await applyInChat([{ type: 'setTrackColor', payload: { trackId: 'track-bass', color: '#ff5500' } }]);
        render(<ThreadHarness />);

        expect(screen.getByRole('button', { name: `Undo Bass, ${lastEntryLabel()}` })).toBeInTheDocument();
        expect(screen.getByText(/Executed:/)).toBeInTheDocument();
    });

    it('names a change to no track by its history label, and keeps its report', async () => {
        await applyInChat([{ type: 'setTempo', payload: { bpm: 128 } }]);
        render(<ThreadHarness />);

        expect(screen.getByRole('button', { name: `Undo ${lastEntryLabel()}` })).toBeInTheDocument();
        expect(screen.getByText(/Executed:/)).toBeInTheDocument();
    });

    it('counts several changes, lists the first six and keeps the report of the rest', async () => {
        await applyInChat([
            turnDownKeys,
            { type: 'setTrackPan', payload: { trackId: 'track-keys', pan: -12, expectedPan: 0 } },
            muteBass,
            { type: 'soloTrack', payload: { trackId: 'track-bass', soloed: true, expectedSoloed: false } },
            { type: 'muteTrack', payload: { trackId: 'track-drums', muted: false, expectedMuted: true } },
            { type: 'soloTrack', payload: { trackId: 'track-drums', soloed: false, expectedSoloed: true } },
            { type: 'setTrackPan', payload: { trackId: 'track-lead', pan: 0, expectedPan: 20 } },
        ]);
        render(<ThreadHarness />);

        const line = screen.getByRole('group', { name: 'Change applied' });
        const listed = within(line).getAllByRole('listitem');
        expect(within(line).getByText('7 changes')).toBeInTheDocument();
        expect(listed.map((item) => item.textContent)).toEqual([
            'Keys, Volume −4.2 dB',
            'Keys, Pan L12',
            'Bass, Muted',
            'Bass, Soloed',
            'Drums, Unmuted',
            'Drums, Solo off',
            '1 more',
        ]);
        expect(screen.getByText(/Executed:/)).toBeInTheDocument();
    });

    it('keeps the report when only some of the changes state a value', async () => {
        await applyInChat([
            turnDownKeys,
            { type: 'setTrackColor', payload: { trackId: 'track-bass', color: '#ff5500' } },
        ]);
        render(<ThreadHarness />);

        expect(screen.getByText('2 changes')).toBeInTheDocument();
        expect(screen.getByText(/Executed:/)).toBeInTheDocument();
    });

    it('keeps a warning under the line and does not mark the reply Failed', async () => {
        failGainFollowUp();
        const message = await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);

        expect(message?.error).toContain('Meter follow-up unavailable');
        const line = screen.getByRole('group', { name: 'Change applied' });
        const warning = screen.getByText(/Meter follow-up unavailable/);
        expect(line.compareDocumentPosition(warning) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(screen.queryByText('Failed')).not.toBeInTheDocument();
    });

    it('keeps a chord notice under the line', async () => {
        await applyInChat([turnDownKeys], 'The chord track was left as it was.');
        render(<ThreadHarness />);

        const line = screen.getByRole('group', { name: 'Change applied' });
        const notice = screen.getByText('The chord track was left as it was.');
        expect(line.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('draws no line for a reply that only drove the transport', async () => {
        const transport = getTransportHandlers();
        clearHandlerRegistry();
        registerHandlerMap({ setPlayback: { ...transport.setPlayback, execute: () => undefined } });

        await applyInChat([{ type: 'setPlayback', payload: { playing: true } }]);
        render(<ThreadHarness />);

        expect(screen.getByText(/Executed:/)).toBeInTheDocument();
        expect(screen.queryByRole('group', { name: /^Change/ })).not.toBeInTheDocument();
    });
});
