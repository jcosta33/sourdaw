import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
vi.mock('#/infra/store/useStore', () => ({ useStore: mocks.useStore }));
vi.mock('#/modules/WorkspaceShell/useCases', () => ({
    closeCollaborationPanel: mocks.closeCollaborationPanel,
}));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: mocks.loggerWarn } }));
vi.mock('../../hooks/useCollaborationState', () => ({
    useCollaborationState: mocks.useCollaborationState,
}));
vi.mock('../../../useCases/collaboration/createSession', () => ({ createSession: mocks.createSession }));
vi.mock('../../../useCases/collaboration/generateInvite', () => ({ generateInvite: mocks.generateInvite }));
vi.mock('../../../useCases/collaboration/acceptAnswer', () => ({ acceptAnswer: mocks.acceptAnswer }));
vi.mock('../../../useCases/collaboration/joinSession', () => ({ joinSession: mocks.joinSession }));
vi.mock('../../../useCases/collaboration/leaveSession', () => ({ leaveSession: mocks.leaveSession }));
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

function makePeer(overrides: Partial<CollaborationState['peers'][number]> = {}): CollaborationState['peers'][number] {
    return {
        id: 'p1',
        name: 'Theo',
        color: '#ef4444',
        isHost: false,
        isConnected: true,
        lastSeen: 0,
        latencyMs: null,
        syncHealth: 'converging',
        ...overrides,
    };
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

    it('renders nothing while the workspace panel is closed', () => {
        const { container } = render(<CollaborationPanel />);
        expect(container).toBeEmptyDOMElement();
    });

    it('mounts as a non-modal bottom-right window with data-bottom-right-window', () => {
        mocks.workspaceOpen = true;
        render(<CollaborationPanel />);
        const panel = screen.getByRole('dialog', { name: 'Collaborate' });
        expect(panel).toHaveAttribute('data-bottom-right-window', '');
        expect(panel).toHaveClass('collab-window');
    });

    it('closes when Escape is pressed on the panel or inside a text field', () => {
        mocks.workspaceOpen = true;
        render(<CollaborationPanel />);

        const panel = screen.getByRole('dialog', { name: 'Collaborate' });
        fireEvent.keyDown(panel, { key: 'Escape' });
        fireEvent.keyDown(screen.getByPlaceholderText('Your name'), { key: 'Escape' });

        expect(mocks.closeCollaborationPanel).toHaveBeenCalledTimes(2);
    });

    it('does not close on other keys and closes via the header close button', () => {
        mocks.workspaceOpen = true;
        render(<CollaborationPanel />);

        const panel = screen.getByRole('dialog', { name: 'Collaborate' });
        fireEvent.keyDown(panel, { key: 'Enter' });
        expect(mocks.closeCollaborationPanel).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
        expect(mocks.closeCollaborationPanel).toHaveBeenCalledTimes(1);
    });

    describe('panel states and status header', () => {
        beforeEach(() => {
            mocks.workspaceOpen = true;
        });

        it('shows "Just you here" before inviting', () => {
            render(<CollaborationPanel />);
            expect(screen.getByRole('status')).toHaveTextContent('Just you here');
            expect(screen.getByText('Not connected to anyone')).toBeInTheDocument();
        });

        it('shows "Waiting for the answer" when the host is waiting alone', () => {
            setState({ isEnabled: true, isHost: true, localName: 'Nadia', peers: [] });
            render(<CollaborationPanel />);

            expect(screen.getByRole('status')).toHaveTextContent('Waiting for the answer');
            expect(screen.getByText('Nobody else is here yet')).toBeInTheDocument();
            expect(screen.queryByRole('list', { name: 'People' })).not.toBeInTheDocument();
            expect(screen.getByText('Nobody has joined yet.')).toBeInTheDocument();
        });

        it('shows "Live, 2 people" and the people-on-a-wire list when live', () => {
            setState({
                isEnabled: true,
                isHost: true,
                localName: 'Nadia',
                localColor: '#3b82f6',
                connectionStatus: 'connected',
                peers: [makePeer({ name: 'Theo' })],
            });
            render(<CollaborationPanel />);

            expect(screen.getByRole('status')).toHaveTextContent('Live, 2 people');
            expect(screen.getByText('Nadia (you)')).toBeInTheDocument();
            expect(screen.getByText('Host. Changes everything, branches too')).toBeInTheDocument();
            expect(screen.getByText('Theo')).toBeInTheDocument();
            expect(screen.getByText('Changes everything except branches')).toBeInTheDocument();
            expect(screen.getByText('Live')).toBeInTheDocument();
            expect(screen.getByText('Ends the session for Theo too.')).toBeInTheDocument();
        });

        it('shows "Connection interrupted" and Away status when a peer disconnects transiently', () => {
            setState({
                isEnabled: true,
                isHost: true,
                localName: 'Nadia',
                peers: [makePeer({ name: 'Theo', isConnected: false })],
            });
            render(<CollaborationPanel />);

            expect(screen.getByRole('status')).toHaveTextContent('Connection interrupted');
            expect(screen.getByText('May reconnect without help')).toBeInTheDocument();
            expect(screen.getByText('Away')).toBeInTheDocument();
        });

        it('shows "Not in step" and "Has to leave and join again" for a diverged peer', () => {
            setState({
                isEnabled: true,
                isHost: true,
                localName: 'Nadia',
                connectionStatus: 'connected',
                peers: [
                    makePeer({ id: 'p1', name: 'Theo' }),
                    makePeer({ id: 'p2', name: 'Mirela', syncHealth: 'diverged' }),
                ],
            });
            render(<CollaborationPanel />);

            expect(screen.getByRole('status')).toHaveTextContent('Live, 3 people');
            expect(screen.getByText('Has to leave and join again')).toBeInTheDocument();
            expect(screen.getByText('Not in step')).toBeInTheDocument();
            expect(screen.getByText('Ends the session for everyone.')).toBeInTheDocument();
        });

        it('shows guest connecting wire state without host invite controls', () => {
            setState({
                isEnabled: true,
                isHost: false,
                localName: 'Theo',
                connectionStatus: 'connecting',
                peers: [makePeer({ id: 'host-1', name: 'Nadia', isHost: true, isConnected: false })],
            });
            render(<CollaborationPanel />);

            expect(screen.getByRole('status')).toHaveTextContent('Connecting');
            expect(screen.getByText('Nadia')).toBeInTheDocument();
            expect(screen.getByText('Host')).toBeInTheDocument();
            expect(screen.getByText('Theo (you)')).toBeInTheDocument();
            expect(screen.getByText('Waiting for Nadia to accept')).toBeInTheDocument();
            expect(screen.getByText('Stops connecting.')).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: 'Create invite' })).not.toBeInTheDocument();
        });

        it('shows connected guest view without invitation controls', () => {
            setState({
                isEnabled: true,
                isHost: false,
                localName: 'Theo',
                connectionStatus: 'connected',
                peers: [makePeer({ id: 'host-1', name: 'Nadia', isHost: true, isConnected: true })],
            });
            render(<CollaborationPanel />);

            expect(screen.getByRole('status')).toHaveTextContent('Live, 2 people');
            expect(screen.getByText('The others go on without you.')).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: 'Create invite' })).not.toBeInTheDocument();
        });

        it('shows guest connection lost state with full-width Leave session button', () => {
            setState({
                isEnabled: true,
                isHost: false,
                localName: 'Theo',
                connectionStatus: 'disconnected',
                error: 'The session host disconnected — this session has ended.',
                peers: [makePeer({ id: 'host-1', name: 'Nadia', isHost: true, isConnected: false })],
            });
            render(<CollaborationPanel />);

            expect(screen.getByRole('status')).toHaveTextContent('The session has ended');
            expect(screen.getByText('Nadia’s connection is gone and did not come back.')).toBeInTheDocument();
            expect(screen.getByText('Your copy of the song is intact')).toBeInTheDocument();
            expect(
                screen.getByText('Then you can go on working alone, or join again with a new invite.')
            ).toBeInTheDocument();
            expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        });

        it('shows the error label fallback when disabled in error state with no message', () => {
            setState({ connectionStatus: 'error', error: null });
            render(<CollaborationPanel />);
            expect(screen.getByRole('status')).toHaveTextContent('Connection error');
        });

        it('maps the expired-answer error string to plainer wording directly below the status row', () => {
            setState({
                isEnabled: true,
                isHost: true,
                connectionStatus: 'connected',
                peers: [makePeer({ name: 'Theo' })],
                error: 'No pending peer connection matches this answer — the invite may have expired',
            });
            render(<CollaborationPanel />);
            const status = screen.getByRole('status');
            const alert = screen.getByRole('alert');
            const list = screen.getByRole('list', { name: 'People' });
            expect(alert).toHaveTextContent(
                'This answer does not match your invite. It may have expired: create a new one.'
            );
            expect(
                Boolean(status.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING)
            ).toBe(true);
            expect(
                Boolean(alert.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING)
            ).toBe(true);
        });

        it('names a quarantined peer in its own alert alongside a transient error', () => {
            setState({
                isEnabled: true,
                isHost: true,
                error: 'Could not send project changes to a peer — they may be out of date.',
                peers: [makePeer({ id: 'peer-2', name: 'Ada' })],
                quarantinedPeerIds: ['peer-2'],
            });
            render(<CollaborationPanel />);

            expect(screen.getByText(/Stopped syncing with Ada/)).toBeInTheDocument();
            expect(screen.getByText(/may be out of date/)).toBeInTheDocument();
            expect(screen.getByText('Not in step')).toBeInTheDocument();
        });
    });

    describe('host controls and peer removal', () => {
        beforeEach(() => {
            mocks.workspaceOpen = true;
        });

        it('shows the invite write-access disclosure to the host', () => {
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            expect(
                screen.getByText('One person at a time. Anyone with an invite can change the whole song.')
            ).toBeInTheDocument();
            expect(mocks.generateInvite).not.toHaveBeenCalled();
        });

        it('lets the host confirm and remove a non-host peer, and dismisses on Cancel', async () => {
            setState({
                isEnabled: true,
                isHost: true,
                connectionStatus: 'connected',
                peers: [makePeer({ id: 'p1', name: 'Ada' })],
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

            fireEvent.click(screen.getByRole('button', { name: 'Remove Ada' }));
            fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

            await waitFor(() => expect(mocks.removePeerFromSession).toHaveBeenCalledExactlyOnceWith('p1'));
        });

        it('shows Remove only for non-host peers when the local user is the host', () => {
            setState({
                isEnabled: true,
                isHost: true,
                connectionStatus: 'connected',
                peers: [
                    makePeer({ id: 'host-1', name: 'Host', isHost: true }),
                    makePeer({ id: 'p2', name: 'Bea', color: '#22c55e' }),
                ],
            });
            render(<CollaborationPanel />);

            expect(screen.getByRole('button', { name: 'Remove Bea' })).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: 'Remove Host' })).not.toBeInTheDocument();
        });

        it('does not show remove buttons when the local user is not the host', () => {
            setState({
                isEnabled: true,
                isHost: false,
                connectionStatus: 'connected',
                peers: [
                    makePeer({ id: 'host-1', name: 'Host', isHost: true }),
                    makePeer({ id: 'p2', name: 'Bea', color: '#22c55e' }),
                ],
            });
            render(<CollaborationPanel />);

            expect(screen.queryByRole('button', { name: /^Remove / })).not.toBeInTheDocument();
        });

        it('clears the removal confirmation when the peer disappears from peers', () => {
            const bea = makePeer({ id: 'p2', name: 'Bea', color: '#22c55e' });
            setState({
                isEnabled: true,
                isHost: true,
                connectionStatus: 'connected',
                peers: [makePeer({ id: 'p1', name: 'Ada' }), bea],
            });
            const { rerender } = render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Remove Ada' }));
            expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument();

            setState({ isEnabled: true, isHost: true, connectionStatus: 'connected', peers: [bea] });
            rerender(<CollaborationPanel />);

            expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
        });

        it('shows the host-removed notice when the session was ended by the host', () => {
            setState({ isEnabled: false, error: HOST_REMOVED_MESSAGE });
            render(<CollaborationPanel />);

            expect(screen.getByText(HOST_REMOVED_MESSAGE)).toBeInTheDocument();
        });

        it('generates an invite and shows the invite code row', async () => {
            mocks.generateInvite.mockResolvedValue('invite-123');
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Create invite' }));

            await waitFor(() => expect(screen.getByText('invite-123')).toBeInTheDocument());
            expect(screen.getByText('Send this invite')).toBeInTheDocument();
        });

        it('keeps the progress word readable while the invite is being created', () => {
            mocks.generateInvite.mockReturnValueOnce(new Promise<never>(() => undefined));
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Create invite' }));

            expect(screen.getByText('Creating…')).toHaveClass('text-text-secondary!');
        });

        it('logs a warning when invite generation fails', async () => {
            mocks.generateInvite.mockRejectedValue(new Error('offer failed'));
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Create invite' }));

            await waitFor(() =>
                expect(mocks.loggerWarn).toHaveBeenCalledWith('Failed to generate invite:', expect.any(Error))
            );
        });

        it('shows the QR code alongside the invite row, generating the invite first when needed', async () => {
            mocks.generateInvite.mockResolvedValue('invite-qr');
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'QR code' }));

            await waitFor(() => expect(screen.getByTestId('qr-invite')).toHaveTextContent('invite-qr'));
            expect(screen.getByText('invite-qr')).toBeInTheDocument();
        });

        it('accepts a pasted answer and resets the answer and invite fields on success', async () => {
            mocks.generateInvite.mockResolvedValue('invite-123');
            mocks.acceptAnswer.mockResolvedValue(undefined);
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Create invite' }));
            await waitFor(() => expect(screen.getByText('invite-123')).toBeInTheDocument());

            fireEvent.change(screen.getByPlaceholderText('Answer'), { target: { value: '  ans-1  ' } });
            fireEvent.click(screen.getByRole('button', { name: 'Accept' }));

            await waitFor(() => expect(mocks.acceptAnswer).toHaveBeenCalledWith('ans-1'));
            expect(screen.queryByText('invite-123')).not.toBeInTheDocument();
        });

        it('logs a warning when accepting the answer fails', async () => {
            mocks.acceptAnswer.mockRejectedValue(new Error('bad answer'));
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            fireEvent.change(screen.getByPlaceholderText('Answer'), { target: { value: 'ans-1' } });
            fireEvent.click(screen.getByRole('button', { name: 'Accept' }));

            await waitFor(() =>
                expect(mocks.loggerWarn).toHaveBeenCalledWith('Failed to accept answer:', expect.any(Error))
            );
        });

        it('keeps leave pending until durable teardown settles', async () => {
            const teardown = Promise.withResolvers<void>();
            mocks.leaveSession.mockReturnValueOnce(teardown.promise);
            setState({ isEnabled: true });
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Leave session' }));

            expect(mocks.leaveSession).toHaveBeenCalledTimes(1);
            expect(screen.getByRole('button', { name: 'Leaving…' })).toBeDisabled();
            expect(screen.getByText('Leaving…')).toHaveClass('text-text-secondary!');

            teardown.resolve();
            await waitFor(() => expect(screen.getByRole('button', { name: 'Leave session' })).toBeEnabled());
        });

        it('handles leave failure and restores the control', async () => {
            const failure = new Error('teardown failed');
            mocks.leaveSession.mockRejectedValueOnce(failure);
            setState({ isEnabled: true });
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Leave session' }));

            await waitFor(() =>
                expect(mocks.loggerWarn).toHaveBeenCalledWith('Failed to leave collaboration session:', failure)
            );
            expect(screen.getByRole('button', { name: 'Leave session' })).toBeEnabled();
        });

        it('copies the generated invite text to the clipboard and reports denial', async () => {
            const pending = Promise.withResolvers<void>();
            mocks.clipboardWriteText.mockReturnValueOnce(pending.promise);
            mocks.generateInvite.mockResolvedValue('invite-copy');
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            await act(async () => {
                fireEvent.click(screen.getByRole('button', { name: 'Create invite' }));
            });
            fireEvent.click(screen.getByRole('button', { name: 'Copy invite code' }));
            expect(mocks.clipboardWriteText).toHaveBeenCalledWith('invite-copy');

            await act(async () => {
                const error = new Error('secret');
                pending.reject(error);
                await expect(pending.promise).rejects.toBe(error);
            });
            expect(mocks.notifyUser).toHaveBeenCalledWith('Could not copy to the clipboard.', 'error');
        });

        it('reverts the copied indicator after the timeout on rapid re-clicks', async () => {
            vi.useFakeTimers();
            mocks.generateInvite.mockResolvedValue('invite-copy');
            setState({ isEnabled: true, isHost: true });
            render(<CollaborationPanel />);

            await act(async () => {
                fireEvent.click(screen.getByRole('button', { name: 'Create invite' }));
                await Promise.resolve();
            });

            const copyButton = screen.getByRole('button', { name: 'Copy invite code' });
            fireEvent.click(copyButton);
            fireEvent.click(copyButton);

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

        it('starts a session with the entered name or defaults to "Host"', async () => {
            render(<CollaborationPanel />);

            fireEvent.change(screen.getByPlaceholderText('Your name'), { target: { value: 'Nadia' } });
            fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
            expect(mocks.createSession).toHaveBeenCalledWith('Nadia');
            await waitFor(() => expect(screen.getByRole('button', { name: 'Start session' })).toBeEnabled());

            fireEvent.change(screen.getByPlaceholderText('Your name'), { target: { value: '' } });
            fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
            expect(mocks.createSession).toHaveBeenCalledWith('Host');
            await waitFor(() => expect(screen.getByRole('button', { name: 'Start session' })).toBeEnabled());
        });

        it('keeps session creation pending until durable replacement settles', async () => {
            const creation = Promise.withResolvers<string>();
            mocks.createSession.mockReturnValueOnce(creation.promise);
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Start session' }));

            expect(screen.getByRole('button', { name: 'Starting…' })).toBeDisabled();
            expect(screen.getByText('Starting…')).toHaveClass('text-text-secondary!');
            creation.resolve('session-id');
            await waitFor(() => expect(screen.getByRole('button', { name: 'Start session' })).toBeEnabled());
        });

        it('handles session creation failure and restores the control', async () => {
            const failure = new Error('creation failed');
            mocks.createSession.mockRejectedValueOnce(failure);
            render(<CollaborationPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Start session' }));

            await waitFor(() =>
                expect(mocks.loggerWarn).toHaveBeenCalledWith('Failed to create collaboration session:', failure)
            );
            expect(screen.getByRole('button', { name: 'Start session' })).toBeEnabled();
        });

        it('joins a session with the shared name field and reveals the answer to send back', async () => {
            mocks.joinSession.mockImplementation(async () => {
                setState({
                    isEnabled: true,
                    isHost: false,
                    connectionStatus: 'connecting',
                    peers: [makePeer({ id: 'host-1', name: 'Nadia', isHost: true, isConnected: false })],
                });
                return 'answer-xyz';
            });
            render(<CollaborationPanel />);

            fireEvent.change(screen.getByPlaceholderText('Your name'), { target: { value: 'Theo' } });
            fireEvent.change(screen.getByPlaceholderText('Paste their invite'), { target: { value: 'inv-1' } });
            fireEvent.click(screen.getByRole('button', { name: 'Join' }));

            await waitFor(() => expect(screen.getByText('answer-xyz')).toBeInTheDocument());
            expect(screen.getByText('Send this answer to Nadia')).toBeInTheDocument();
            expect(mocks.joinSession).toHaveBeenCalledWith('inv-1', 'Theo');
        });

        it('copies the join answer back to the clipboard', async () => {
            mocks.joinSession.mockImplementation(async () => {
                setState({
                    isEnabled: true,
                    isHost: false,
                    connectionStatus: 'connecting',
                    peers: [makePeer({ id: 'host-1', name: 'Nadia', isHost: true, isConnected: false })],
                });
                return 'answer-xyz';
            });
            render(<CollaborationPanel />);

            fireEvent.change(screen.getByPlaceholderText('Paste their invite'), { target: { value: 'inv-1' } });
            fireEvent.click(screen.getByRole('button', { name: 'Join' }));
            await waitFor(() => expect(screen.getByText('answer-xyz')).toBeInTheDocument());

            const copyButton = screen.getByRole('button', { name: 'Copy invite code' });
            const pending = Promise.withResolvers<void>();
            mocks.clipboardWriteText.mockReturnValueOnce(pending.promise);
            fireEvent.click(copyButton);
            expect(mocks.clipboardWriteText).toHaveBeenCalledWith('answer-xyz');
            await act(async () => {
                pending.resolve();
                await pending.promise;
            });
            expect(screen.getByRole('button', { name: 'Copied invite code' })).toBeInTheDocument();
        });

        it('keeps one join pending until session negotiation completes', async () => {
            const joining = Promise.withResolvers<string>();
            mocks.joinSession.mockImplementationOnce(async () => {
                const answer = await joining.promise;
                setState({ isEnabled: true, isHost: false, connectionStatus: 'connecting' });
                return answer;
            });
            render(<CollaborationPanel />);

            fireEvent.change(screen.getByPlaceholderText('Paste their invite'), { target: { value: 'inv-held' } });
            fireEvent.click(screen.getByRole('button', { name: 'Join' }));

            await waitFor(() => expect(mocks.joinSession).toHaveBeenCalledOnce());
            const pendingButton = screen.getByRole('button', { name: 'Creating…' });
            expect(pendingButton).toBeDisabled();
            expect(screen.getByText('Creating…')).toHaveClass('text-text-secondary!');

            joining.resolve('answer-held');
            await waitFor(() => expect(screen.getByText('answer-held')).toBeInTheDocument());
        });

        it('logs a warning when joining fails and disables Join when invite is empty', async () => {
            mocks.joinSession.mockRejectedValue(new Error('join failed'));
            render(<CollaborationPanel />);

            expect(screen.getByRole('button', { name: 'Join' })).toBeDisabled();

            fireEvent.change(screen.getByPlaceholderText('Paste their invite'), { target: { value: 'inv-1' } });
            fireEvent.click(screen.getByRole('button', { name: 'Join' }));

            await waitFor(() =>
                expect(mocks.loggerWarn).toHaveBeenCalledWith('Failed to join session:', expect.any(Error))
            );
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
