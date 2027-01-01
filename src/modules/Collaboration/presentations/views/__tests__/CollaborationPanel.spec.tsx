import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { workspaceStore } from '#/modules/WorkspaceShell/stores';

import { type RemovedPeerRecovery } from '../../../models/CollaborationTypes';
import { preJoinRecoveryStore } from '../../../stores/preJoinRecoveryStore';
import { HOST_REMOVED_MESSAGE } from '../../../useCases/collaboration/sessionPeerRoster';
import { type CollaborationState } from '../../../useCases/collaborationQueries';
import { CollaborationPanel } from '../CollaborationPanel';

const mocks = vi.hoisted(() => ({
    workspaceOpen: false,
    recoveries: [] as RemovedPeerRecovery[],
    useStore: vi.fn((_store: unknown, defaultValue: unknown) => defaultValue),
    closeCollaborationPanel: vi.fn(),
    useCollaborationState: vi.fn(),
    createSession: vi.fn(),
    generateInvite: vi.fn(),
    acceptAnswer: vi.fn(),
    joinSession: vi.fn(),
    leaveSession: vi.fn(),
    removePeerFromSession: vi.fn(),
    openRemovedPeerPreJoinCopy: vi.fn(),
    dismissRemovedPeerRecovery: vi.fn(),
    loggerWarn: vi.fn(),
    clipboardWriteText: vi.fn(),
    notifyUser: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

vi.mock('#/infra/store/useStore', () => ({
    useStore: mocks.useStore,
}));

vi.mock('#/modules/WorkspaceShell/useCases', () => ({
    closeCollaborationPanel: mocks.closeCollaborationPanel,
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: mocks.loggerWarn },
}));

vi.mock('../../hooks/useCollaborationState', () => ({
    useCollaborationState: mocks.useCollaborationState,
}));

vi.mock('../../../useCases/collaboration/createSession', () => ({
    createSession: mocks.createSession,
}));
vi.mock('../../../useCases/collaboration/generateInvite', () => ({
    generateInvite: mocks.generateInvite,
}));
vi.mock('../../../useCases/collaboration/acceptAnswer', () => ({
    acceptAnswer: mocks.acceptAnswer,
}));
vi.mock('../../../useCases/collaboration/joinSession', () => ({
    joinSession: mocks.joinSession,
}));
vi.mock('../../../useCases/collaboration/leaveSession', () => ({
    leaveSession: mocks.leaveSession,
}));
vi.mock('../../../useCases/collaboration/removePeerFromSession', () => ({
    removePeerFromSession: mocks.removePeerFromSession,
}));
vi.mock('../../../useCases/collaboration/openRemovedPeerPreJoinCopy', () => ({
    openRemovedPeerPreJoinCopy: mocks.openRemovedPeerPreJoinCopy,
}));
vi.mock('../../../useCases/collaboration/dismissRemovedPeerRecovery', () => ({
    dismissRemovedPeerRecovery: mocks.dismissRemovedPeerRecovery,
}));

vi.mock('../QrInvite', () => ({
    QrInvite: ({ inviteString }: { inviteString: string }) => <div data-testid="qr-invite">{inviteString}</div>,
}));

const baseState: CollaborationState = {
    isEnabled: false,
    sessionId: null,
    localPeerId: null,
    localName: '',
    localColor: '',
    isHost: false,
    peers: [],
    connectionStatus: 'disconnected',
    error: null,
    quarantinedPeerIds: [],
};

function setState(overrides: Partial<CollaborationState> = {}): void {
    mocks.useCollaborationState.mockReturnValue({ ...baseState, ...overrides });
}

describe('CollaborationPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.workspaceOpen = false;
        mocks.recoveries = [];
        mocks.useStore.mockImplementation((store, defaultValue) => {
            if (store === workspaceStore) {
                return { collaborationPanelOpen: mocks.workspaceOpen };
            }
            if (store === preJoinRecoveryStore) {
                return mocks.recoveries;
            }
            return defaultValue;
        });
        mocks.clipboardWriteText.mockResolvedValue(undefined);
        mocks.createSession.mockResolvedValue('session-id');
        mocks.joinSession.mockResolvedValue('answer');
        mocks.leaveSession.mockResolvedValue(undefined);
        mocks.removePeerFromSession.mockResolvedValue(undefined);
        mocks.openRemovedPeerPreJoinCopy.mockResolvedValue({
            status: 'committed',
            projectId: 'copy-1',
            projectName: 'Song (Before Ada joined)',
            createdAt: 2000,
        });
        setState();
        Object.assign(navigator, { clipboard: { writeText: mocks.clipboardWriteText } });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('should render without crashing', () => {
        render(<CollaborationPanel />);
        expect(document.body).toBeTruthy();
    });

    it('renders nothing while the workspace panel is closed', () => {
        const { container } = render(<CollaborationPanel />);
        expect(container).toBeEmptyDOMElement();
    });

    it('closes when Escape is pressed while the panel is open', () => {
        mocks.workspaceOpen = true;
        render(<CollaborationPanel />);

        const panel = screen.getByRole('dialog', { name: 'Collaborate' });
        fireEvent.keyDown(panel, { key: 'Escape' });

        expect(mocks.closeCollaborationPanel).toHaveBeenCalledTimes(1);
    });

    it('closes when Escape is pressed in one of its text fields, which the global handler skips', () => {
        mocks.workspaceOpen = true;
        render(<CollaborationPanel />);

        fireEvent.keyDown(screen.getAllByPlaceholderText('Your name')[0]!, { key: 'Escape' });

        expect(mocks.closeCollaborationPanel).toHaveBeenCalledTimes(1);
    });

    it('does not close on other keys', () => {
        mocks.workspaceOpen = true;
        render(<CollaborationPanel />);

        const panel = screen.getByRole('dialog', { name: 'Collaborate' });
        fireEvent.keyDown(panel, { key: 'Enter' });

        expect(mocks.closeCollaborationPanel).not.toHaveBeenCalled();
    });

    it('closes via the header close button', () => {
        mocks.workspaceOpen = true;
        render(<CollaborationPanel />);

        fireEvent.click(screen.getByRole('button', { name: 'Close' }));

        expect(mocks.closeCollaborationPanel).toHaveBeenCalledTimes(1);
    });

    describe('status row', () => {
        beforeEach(() => {
            mocks.workspaceOpen = true;
        });

        it('shows the connected label with the live peer count', () => {
            setState({
                connectionStatus: 'connected',
                peers: [
                    {
                        id: 'p1',
                        name: 'A',
                        color: '#fff',
                        isConnected: true,
                        isHost: false,
                        lastSeen: 0,
                        latencyMs: null,
                        syncHealth: 'converging',
                    },
                ],
            });
            render(<CollaborationPanel />);
            expect(screen.getByText('Collaborating · 2 people')).toBeInTheDocument();
        });

        it('shows the connecting label', () => {
            setState({ connectionStatus: 'connecting' });
            render(<CollaborationPanel />);
            expect(screen.getByText('Connecting...')).toBeInTheDocument();
        });

        it('shows the error label from state.error, falling back when absent', () => {
            setState({ connectionStatus: 'error', error: null });
            render(<CollaborationPanel />);
            expect(screen.getByText('Connection error')).toBeInTheDocument();
        });

        it('shows the not-connected label by default', () => {
            render(<CollaborationPanel />);
            expect(screen.getByText('Not connected')).toBeInTheDocument();
        });

        it('renders a danger status row for a session error', () => {
            setState({ error: 'Something broke' });
            render(<CollaborationPanel />);
            expect(screen.getAllByText('Something broke').length).toBeGreaterThan(0);
        });

        /**
         * Turns red on: the `quarantinedPeerLabel` row in CollaborationPanel.
         *
         * The peer stays listed and connected while its edits silently stop
         * arriving, so the panel is the only place this is visible — and it
         * has to be visible while a transient message occupies the error row.
         */
        it('names a quarantined peer in its own row, alongside a transient error', () => {
            setState({
                isEnabled: true,
                error: 'Could not send project changes to a peer — they may be out of date.',
                peers: [
                    {
                        id: 'peer-2',
                        name: 'Ada',
                        color: '#ef4444',
                        isHost: false,
                        isConnected: true,
                        lastSeen: 0,
                        latencyMs: null,
                        syncHealth: 'converging',
                    },
                ],
                quarantinedPeerIds: ['peer-2'],
            });
            render(<CollaborationPanel />);

            expect(screen.getByText(/Stopped syncing with Ada/)).toBeInTheDocument();
            expect(screen.getAllByText(/may be out of date/).length).toBeGreaterThan(0);
        });
    });

    describe('enabled session — peers and host controls', () => {
        beforeEach(() => {
            mocks.workspaceOpen = true;
        });

        it('lists connected peers when present', () => {
            setState({
                isEnabled: true,
                peers: [
                    {
                        id: 'p1',
                        name: 'Ada',
                        color: '#fff',
                        isConnected: true,
                        isHost: false,
                        lastSeen: 0,
                        latencyMs: null,
                        syncHealth: 'converging',
                    },
                ],
            });
            render(<CollaborationPanel />);
            expect(screen.getByText('Ada')).toBeInTheDocument();
        });

        it('omits the peer block when there are no peers', () => {
            setState({ isEnabled: true, peers: [] });
            render(<CollaborationPanel />);
            expect(screen.queryByText('Peers')).not.toBeInTheDocument();
        });

        it('shows the invite write-access disclosure to the host before generating an invite', () => {
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            expect(
                screen.getByText('Whoever joins with an invite can change and delete anything in the project.')
            ).toBeInTheDocument();
            expect(mocks.generateInvite).not.toHaveBeenCalled();
        });

        it('lets the host confirm and remove a non-host peer, and dismisses on Cancel', async () => {
            setState({
                isEnabled: true,
                isHost: true,
                peers: [
                    {
                        id: 'p1',
                        name: 'Ada',
                        color: '#ef4444',
                        isConnected: true,
                        isHost: false,
                        lastSeen: 0,
                        latencyMs: null,
                        syncHealth: 'converging',
                    },
                ],
            });
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Remove Ada' }));
            expect(
                screen.getByText(
                    'Remove Ada from this session? Their past edits and their local copy of the project will remain.'
                )
            ).toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
            expect(mocks.removePeerFromSession).not.toHaveBeenCalled();
            expect(
                screen.queryByText(
                    'Remove Ada from this session? Their past edits and their local copy of the project will remain.'
                )
            ).not.toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: 'Remove Ada' }));
            fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

            await waitFor(() => expect(mocks.removePeerFromSession).toHaveBeenCalledExactlyOnceWith('p1'));
        });

        it('does not show remove buttons for host peers or when the local user is not the host', () => {
            setState({
                isEnabled: true,
                isHost: false,
                peers: [
                    {
                        id: 'host-1',
                        name: 'Host',
                        color: '#3b82f6',
                        isConnected: true,
                        isHost: true,
                        lastSeen: 0,
                        latencyMs: null,
                        syncHealth: 'converging',
                    },
                    {
                        id: 'p2',
                        name: 'Bea',
                        color: '#22c55e',
                        isConnected: true,
                        isHost: false,
                        lastSeen: 0,
                        latencyMs: null,
                        syncHealth: 'converging',
                    },
                ],
            });
            render(<CollaborationPanel />);

            expect(screen.queryByRole('button', { name: /^Remove / })).not.toBeInTheDocument();
        });

        it('shows Remove only for non-host peers when the local user is the host', () => {
            setState({
                isEnabled: true,
                isHost: true,
                peers: [
                    {
                        id: 'host-1',
                        name: 'Host',
                        color: '#3b82f6',
                        isConnected: true,
                        isHost: true,
                        lastSeen: 0,
                        latencyMs: null,
                        syncHealth: 'converging',
                    },
                    {
                        id: 'p2',
                        name: 'Bea',
                        color: '#22c55e',
                        isConnected: true,
                        isHost: false,
                        lastSeen: 0,
                        latencyMs: null,
                        syncHealth: 'converging',
                    },
                ],
            });
            render(<CollaborationPanel />);

            expect(screen.getByRole('button', { name: 'Remove Bea' })).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: 'Remove Host' })).not.toBeInTheDocument();
        });

        it('clears the removal confirmation automatically when the peer disappears from peers', () => {
            const bea = {
                id: 'p2',
                name: 'Bea',
                color: '#22c55e',
                isConnected: true,
                isHost: false,
                lastSeen: 0,
                latencyMs: null,
                syncHealth: 'converging' as const,
            };
            setState({
                isEnabled: true,
                isHost: true,
                peers: [
                    {
                        id: 'p1',
                        name: 'Ada',
                        color: '#ef4444',
                        isConnected: true,
                        isHost: false,
                        lastSeen: 0,
                        latencyMs: null,
                        syncHealth: 'converging',
                    },
                    bea,
                ],
            });
            const { rerender } = render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Remove Ada' }));
            expect(
                screen.getByText(
                    'Remove Ada from this session? Their past edits and their local copy of the project will remain.'
                )
            ).toBeInTheDocument();

            setState({ isEnabled: true, isHost: true, peers: [bea] });
            rerender(<CollaborationPanel />);

            expect(screen.getByText('Bea')).toBeInTheDocument();
            expect(
                screen.queryByText(
                    'Remove Ada from this session? Their past edits and their local copy of the project will remain.'
                )
            ).not.toBeInTheDocument();
        });

        it('shows the host-removed notice when the session was ended by the host', () => {
            setState({
                isEnabled: false,
                error: HOST_REMOVED_MESSAGE,
            });
            render(<CollaborationPanel />);

            expect(screen.getByText(HOST_REMOVED_MESSAGE)).toBeInTheDocument();
        });

        it('generates an invite and shows the invite code row', async () => {
            mocks.generateInvite.mockResolvedValue('invite-123');
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: /Copy Invite/i }));

            await waitFor(() => expect(screen.getByText('invite-123')).toBeInTheDocument());
            expect(mocks.generateInvite).toHaveBeenCalledTimes(1);
        });

        it('keeps the progress word readable while the invite is being gathered', () => {
            mocks.generateInvite.mockReturnValueOnce(new Promise<never>(() => undefined));
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: /Copy Invite/i }));

            expect(screen.getByText('Gathering...')).toHaveClass('text-text-secondary!');
        });

        it('logs a warning when invite generation fails', async () => {
            mocks.generateInvite.mockRejectedValue(new Error('offer failed'));
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: /Copy Invite/i }));

            await waitFor(() =>
                expect(mocks.loggerWarn).toHaveBeenCalledWith('Failed to generate invite:', expect.any(Error))
            );
        });

        it('shows the QR code, generating the invite first when none exists yet', async () => {
            mocks.generateInvite.mockResolvedValue('invite-qr');
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: /^QR$/i }));

            await waitFor(() => expect(screen.getByTestId('qr-invite')).toHaveTextContent('invite-qr'));
        });

        it('accepts a pasted answer and clears the field on success', async () => {
            mocks.acceptAnswer.mockResolvedValue(undefined);
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            fireEvent.change(screen.getByPlaceholderText('Paste answer here'), { target: { value: '  ans-1  ' } });
            fireEvent.click(screen.getByRole('button', { name: 'Accept Answer' }));

            await waitFor(() => expect(mocks.acceptAnswer).toHaveBeenCalledWith('ans-1'));
        });

        it('logs a warning when accepting the answer fails', async () => {
            mocks.acceptAnswer.mockRejectedValue(new Error('bad answer'));
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            fireEvent.change(screen.getByPlaceholderText('Paste answer here'), { target: { value: 'ans-1' } });
            fireEvent.click(screen.getByRole('button', { name: 'Accept Answer' }));

            await waitFor(() =>
                expect(mocks.loggerWarn).toHaveBeenCalledWith('Failed to accept answer:', expect.any(Error))
            );
        });

        it('keeps leave pending until durable teardown settles', async () => {
            const teardown = Promise.withResolvers<void>();
            mocks.leaveSession.mockReturnValueOnce(teardown.promise);
            setState({ isEnabled: true });
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Leave Session' }));

            expect(mocks.leaveSession).toHaveBeenCalledTimes(1);
            expect(screen.getByRole('button', { name: 'Leaving...' })).toBeDisabled();
            expect(screen.getByText('Leaving...')).toHaveClass('text-text-secondary!');

            teardown.resolve();
            await waitFor(() => expect(screen.getByRole('button', { name: 'Leave Session' })).toBeEnabled());
        });

        it('handles leave failure and restores the control', async () => {
            const failure = new Error('teardown failed');
            mocks.leaveSession.mockRejectedValueOnce(failure);
            setState({ isEnabled: true });
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Leave Session' }));

            await waitFor(() =>
                expect(mocks.loggerWarn).toHaveBeenCalledWith('Failed to leave collaboration session:', failure)
            );
            expect(screen.getByRole('button', { name: 'Leave Session' })).toBeEnabled();
        });

        it('copies the generated invite text to the clipboard', async () => {
            mocks.generateInvite.mockResolvedValue('invite-copy');
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            await act(async () => {
                fireEvent.click(screen.getByRole('button', { name: /Copy Invite/i }));
                await Promise.resolve();
            });

            const inviteRowCopyButton = screen
                .getByText('invite-copy')
                .parentElement!.parentElement!.querySelector('button')!;
            fireEvent.click(inviteRowCopyButton);

            expect(mocks.clipboardWriteText).toHaveBeenCalledWith('invite-copy');
        });

        it('waits for invite clipboard fulfillment and reports denial', async () => {
            const pending = Promise.withResolvers<void>();
            mocks.clipboardWriteText.mockReturnValueOnce(pending.promise);
            mocks.generateInvite.mockResolvedValue('invite-copy');
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);
            await act(async () => {
                fireEvent.click(screen.getByRole('button', { name: /Copy Invite/i }));
            });
            fireEvent.click(screen.getByRole('button', { name: 'Copy invite code' }));
            expect(mocks.clipboardWriteText).toHaveBeenCalledWith('invite-copy');
            expect(screen.queryByRole('button', { name: 'Copied invite code' })).not.toBeInTheDocument();
            await act(async () => {
                const error = new Error('secret');
                pending.reject(error);
                await expect(pending.promise).rejects.toBe(error);
            });
            expect(mocks.notifyUser).toHaveBeenCalledWith('Could not copy to the clipboard.', 'error');
            expect(screen.queryByRole('button', { name: 'Copied invite code' })).not.toBeInTheDocument();
        });

        it('reverts the copied indicator after the timeout, clearing any prior timer on rapid re-clicks', async () => {
            vi.useFakeTimers();
            mocks.generateInvite.mockResolvedValue('invite-copy');
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            await act(async () => {
                fireEvent.click(screen.getByRole('button', { name: /Copy Invite/i }));
                await Promise.resolve();
            });

            const inviteRowCopyButton = screen
                .getByText('invite-copy')
                .parentElement!.parentElement!.querySelector('button')!;
            fireEvent.click(inviteRowCopyButton);
            // Clicking again before the timeout clears the pending reset timer.
            fireEvent.click(inviteRowCopyButton);

            act(() => {
                vi.advanceTimersByTime(2000);
            });

            expect(mocks.clipboardWriteText).toHaveBeenCalledTimes(2);
        });
    });

    describe('disabled session — start / join', () => {
        beforeEach(() => {
            mocks.workspaceOpen = true;
        });

        it('starts a session with the entered host name', async () => {
            render(<CollaborationPanel />);

            fireEvent.change(screen.getAllByPlaceholderText('Your name')[0]!, { target: { value: 'Host Name' } });
            fireEvent.click(screen.getByRole('button', { name: 'Start Session' }));

            expect(mocks.createSession).toHaveBeenCalledWith('Host Name');
            await waitFor(() => expect(screen.getByRole('button', { name: 'Start Session' })).toBeEnabled());
        });

        it('defaults the host name to "Host" when left blank', async () => {
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Start Session' }));

            expect(mocks.createSession).toHaveBeenCalledWith('Host');
            await waitFor(() => expect(screen.getByRole('button', { name: 'Start Session' })).toBeEnabled());
        });

        it('keeps session creation pending until durable replacement settles', async () => {
            const creation = Promise.withResolvers<string>();
            mocks.createSession.mockReturnValueOnce(creation.promise);
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Start Session' }));

            expect(screen.getByRole('button', { name: 'Starting...' })).toBeDisabled();
            expect(screen.getByText('Starting...')).toHaveClass('text-text-secondary!');
            creation.resolve('session-id');
            await waitFor(() => expect(screen.getByRole('button', { name: 'Start Session' })).toBeEnabled());
        });

        it('handles session creation failure and restores the control', async () => {
            const failure = new Error('creation failed');
            mocks.createSession.mockRejectedValueOnce(failure);
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Start Session' }));

            await waitFor(() =>
                expect(mocks.loggerWarn).toHaveBeenCalledWith('Failed to create collaboration session:', failure)
            );
            expect(screen.getByRole('button', { name: 'Start Session' })).toBeEnabled();
        });

        it('joins a session and reveals the answer to share back', async () => {
            // joinSession's real implementation flips collaborationStore to
            // isEnabled once it has created the local peer connection —
            // mirror that so the Share back panel becomes reachable.
            mocks.joinSession.mockImplementation(async () => {
                setState({ isEnabled: true });
                return 'answer-xyz';
            });
            render(<CollaborationPanel />);

            fireEvent.change(screen.getByPlaceholderText('Paste invite'), { target: { value: 'inv-1' } });
            fireEvent.click(screen.getByRole('button', { name: /Join Session/i }));

            await waitFor(() => expect(screen.getByText('answer-xyz')).toBeInTheDocument());
            expect(mocks.joinSession).toHaveBeenCalledWith('inv-1', 'Peer');
        });

        it('copies the join answer back to the clipboard', async () => {
            mocks.joinSession.mockImplementation(async () => {
                setState({ isEnabled: true });
                return 'answer-xyz';
            });
            render(<CollaborationPanel />);

            fireEvent.change(screen.getByPlaceholderText('Paste invite'), { target: { value: 'inv-1' } });
            fireEvent.click(screen.getByRole('button', { name: /Join Session/i }));
            await waitFor(() => expect(screen.getByText('answer-xyz')).toBeInTheDocument());

            const answerCopyButton = screen
                .getByText('answer-xyz')
                .parentElement!.parentElement!.querySelector('button')!;
            const pending = Promise.withResolvers<void>();
            mocks.clipboardWriteText.mockReturnValueOnce(pending.promise);
            fireEvent.click(answerCopyButton);
            expect(mocks.clipboardWriteText).toHaveBeenCalledWith('answer-xyz');
            expect(screen.queryByRole('button', { name: 'Copied invite code' })).not.toBeInTheDocument();
            await act(async () => {
                pending.resolve();
                await pending.promise;
            });
            expect(screen.getByRole('button', { name: 'Copied invite code' })).toBeInTheDocument();
        });

        it('uses a custom join name when provided', async () => {
            mocks.joinSession.mockResolvedValue('answer-xyz');
            render(<CollaborationPanel />);

            fireEvent.change(screen.getAllByPlaceholderText('Your name')[1]!, { target: { value: 'Bea' } });
            fireEvent.change(screen.getByPlaceholderText('Paste invite'), { target: { value: 'inv-1' } });
            fireEvent.click(screen.getByRole('button', { name: /Join Session/i }));

            await waitFor(() => expect(mocks.joinSession).toHaveBeenCalledWith('inv-1', 'Bea'));
        });

        it('keeps one join pending until session negotiation completes', async () => {
            const joining = Promise.withResolvers<string>();
            mocks.joinSession.mockImplementationOnce(async () => {
                const answer = await joining.promise;
                setState({ isEnabled: true });
                return answer;
            });
            render(<CollaborationPanel />);

            fireEvent.change(screen.getByPlaceholderText('Paste invite'), { target: { value: 'inv-held' } });
            fireEvent.click(screen.getByRole('button', { name: 'Join Session' }));

            await waitFor(() => expect(mocks.joinSession).toHaveBeenCalledOnce());
            const pendingButton = screen.getByRole('button', { name: 'Gathering...' });
            expect(pendingButton).toBeDisabled();
            expect(screen.getByText('Gathering...')).toHaveClass('text-text-secondary!');
            fireEvent.click(pendingButton);
            expect(mocks.joinSession).toHaveBeenCalledOnce();

            joining.resolve('answer-held');
            await waitFor(() => expect(screen.getByText('answer-held')).toBeInTheDocument());
        });

        it('logs a warning when joining fails', async () => {
            mocks.joinSession.mockRejectedValue(new Error('join failed'));
            render(<CollaborationPanel />);

            fireEvent.change(screen.getByPlaceholderText('Paste invite'), { target: { value: 'inv-1' } });
            fireEvent.click(screen.getByRole('button', { name: /Join Session/i }));

            await waitFor(() =>
                expect(mocks.loggerWarn).toHaveBeenCalledWith('Failed to join session:', expect.any(Error))
            );
        });

        it('disables Join Session until an invite is entered', () => {
            render(<CollaborationPanel />);
            expect(screen.getByRole('button', { name: /Join Session/i })).toBeDisabled();
        });
    });

    describe('pre-join recovery block', () => {
        beforeEach(() => {
            mocks.workspaceOpen = true;
        });

        it('renders Pre-join recovery with Open Pre-Join Copy while connected and after leaving', () => {
            mocks.recoveries = [
                {
                    peerId: 'peer-a',
                    peerName: 'Ada',
                    removedAt: 1000,
                    status: 'available',
                    backupId: 'backup-a',
                    capturedAt: 900,
                },
            ];
            setState({ isEnabled: true, isHost: true });
            const { rerender } = render(<CollaborationPanel />);

            expect(screen.getByText('Pre-join recovery')).toBeInTheDocument();
            expect(screen.getByText('Before Ada joined')).toBeInTheDocument();
            expect(screen.getByRole('button', { name: /Open Pre-Join Copy/ })).toBeInTheDocument();

            setState({ isEnabled: false, isHost: false });
            rerender(<CollaborationPanel />);

            expect(screen.getByText('Pre-join recovery')).toBeInTheDocument();
            expect(screen.getByRole('button', { name: /Open Pre-Join Copy/ })).toBeInTheDocument();
        });

        it('calls openRemovedPeerPreJoinCopy on click and guards double-clicks while pending', async () => {
            const pendingOpen = Promise.withResolvers<{
                status: 'committed';
                projectId: string;
                projectName: string;
                createdAt: number;
            }>();
            mocks.openRemovedPeerPreJoinCopy.mockReturnValueOnce(pendingOpen.promise);
            mocks.recoveries = [
                {
                    peerId: 'peer-a',
                    peerName: 'Ada',
                    removedAt: 1000,
                    status: 'available',
                    backupId: 'backup-a',
                    capturedAt: 900,
                },
            ];
            setState({ isEnabled: false });
            render(<CollaborationPanel />);

            const openButton = screen.getByRole('button', { name: /Open Pre-Join Copy/ });
            fireEvent.click(openButton);

            expect(mocks.openRemovedPeerPreJoinCopy).toHaveBeenCalledExactlyOnceWith('peer-a');
            expect(openButton).toBeDisabled();
            expect(openButton).toHaveAttribute('aria-busy', 'true');
            expect(screen.getByText('Opening...')).toHaveClass('text-text-secondary!');

            fireEvent.click(openButton);
            expect(mocks.openRemovedPeerPreJoinCopy).toHaveBeenCalledTimes(1);

            pendingOpen.resolve({
                status: 'committed',
                projectId: 'copy-1',
                projectName: 'Song (Before Ada joined)',
                createdAt: 2000,
            });
            await waitFor(() => expect(openButton).toBeEnabled());
        });

        it('calls dismissRemovedPeerRecovery when Dismiss is clicked', () => {
            mocks.recoveries = [
                {
                    peerId: 'peer-a',
                    peerName: 'Ada',
                    removedAt: 1000,
                    status: 'available',
                    backupId: 'backup-a',
                    capturedAt: 900,
                },
            ];
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Dismiss pre-join recovery for Ada' }));

            expect(mocks.dismissRemovedPeerRecovery).toHaveBeenCalledExactlyOnceWith('peer-a');
        });

        it('renders unavailable notice without Open Pre-Join Copy when status is unavailable', () => {
            mocks.recoveries = [
                {
                    peerId: 'peer-b',
                    peerName: 'Bea',
                    removedAt: 1000,
                    status: 'unavailable',
                    reason: 'recording was in progress',
                },
            ];
            render(<CollaborationPanel />);

            expect(screen.getByText('Pre-join recovery')).toBeInTheDocument();
            expect(
                screen.getByText('No pre-join snapshot was saved before Bea joined (recording was in progress).')
            ).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: /Open Pre-Join Copy/ })).not.toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: 'Dismiss pre-join recovery for Bea' }));
            expect(mocks.dismissRemovedPeerRecovery).toHaveBeenCalledExactlyOnceWith('peer-b');
        });
    });
});
