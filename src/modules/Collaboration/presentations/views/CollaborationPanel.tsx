import { type KeyboardEvent, type ReactElement, useState } from 'react';

import { X, Copy, Users, Wifi, WifiOff, Loader2, QrCode } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawUtilityNotice } from '#/components/daw/DawUtilityNotice';
import { DawUtilityPanel } from '#/components/daw/DawUtilityPanel';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import { workspaceStore } from '#/modules/WorkspaceShell/stores';
import { closeCollaborationPanel } from '#/modules/WorkspaceShell/useCases';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { acceptAnswer } from '../../useCases/collaboration/acceptAnswer';
import { createSession } from '../../useCases/collaboration/createSession';
import { generateInvite } from '../../useCases/collaboration/generateInvite';
import { joinSession } from '../../useCases/collaboration/joinSession';
import { leaveSession } from '../../useCases/collaboration/leaveSession';
import { removePeerFromSession } from '../../useCases/collaboration/removePeerFromSession';
import { CollaborationBlock } from '../components/CollaborationBlock';
import { CollaborationStatusRow } from '../components/CollaborationStatusRow';
import { InviteCodeRow } from '../components/InviteCodeRow';
import { PeerPresenceRow } from '../components/PeerPresenceRow';
import { useClipboardFeedback } from '../hooks/useClipboardFeedback';
import { useCollaborationState } from '../hooks/useCollaborationState';

import { QrInvite } from './QrInvite';

type CollaborationWorkspaceState = {
    collaborationPanelOpen: boolean;
};

const defaultWorkspaceState: CollaborationWorkspaceState = {
    collaborationPanelOpen: false,
};

export const CollaborationPanel = (): ReactElement | null => {
    const workspace = useStore(workspaceStore, defaultWorkspaceState);
    const panelOpen = workspace.collaborationPanelOpen;

    const state = useCollaborationState();
    const [hostName, setHostName] = useState('');
    const [inviteString, setInviteString] = useState('');
    const [showQr, setShowQr] = useState(false);
    const [answerString, setAnswerString] = useState('');
    const [joinInvite, setJoinInvite] = useState('');
    const [joinName, setJoinName] = useState('');
    const [joinAnswer, setJoinAnswer] = useState('');
    const { copied: copiedInvite, copy: handleCopyInvite } = useClipboardFeedback(inviteString);
    const { copied: copiedAnswer, copy: handleCopyAnswer } = useClipboardFeedback(joinAnswer);
    const [isGeneratingInvite, setIsGeneratingInvite] = useState(false);
    const [isCreating, setIsCreating] = useState(false);
    const [isJoining, setIsJoining] = useState(false);
    const [isLeaving, setIsLeaving] = useState(false);
    const [peerPendingRemoval, setPeerPendingRemoval] = useState<{ id: string; name: string } | null>(null);
    const [isRemovingPeer, setIsRemovingPeer] = useState(false);
    if (!panelOpen) {
        return null;
    }

    const activePendingRemoval =
        peerPendingRemoval && state.peers.some((peer) => peer.id === peerPendingRemoval.id)
            ? peerPendingRemoval
            : null;

    const handlePanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key === 'Escape') {
            event.stopPropagation();
            closeCollaborationPanel();
        }
    };

    const handleCreate = async () => {
        setIsCreating(true);
        try {
            await createSession(hostName.trim() || 'Host');
        } catch (error) {
            logger.warn('Failed to create collaboration session:', error);
        } finally {
            setIsCreating(false);
        }
    };

    const handleGenerateInvite = async () => {
        setIsGeneratingInvite(true);
        try {
            const invite = await generateInvite();
            setInviteString(invite);
            setShowQr(false);
        } catch (error) {
            logger.warn('Failed to generate invite:', error);
        } finally {
            setIsGeneratingInvite(false);
        }
    };

    const handleShowQr = async () => {
        if (!inviteString) {
            await handleGenerateInvite();
        }
        setShowQr(true);
    };

    const handleAcceptAnswer = async () => {
        try {
            await acceptAnswer(answerString.trim());
            setAnswerString('');
        } catch (error) {
            logger.warn('Failed to accept answer:', error);
        }
    };

    const handleJoin = async () => {
        setIsJoining(true);
        try {
            const answer = await joinSession(joinInvite.trim(), joinName.trim() || 'Peer');
            setJoinAnswer(answer);
            setJoinInvite('');
        } catch (error) {
            logger.warn('Failed to join session:', error);
        } finally {
            setIsJoining(false);
        }
    };

    const handleLeave = async () => {
        setIsLeaving(true);
        try {
            await leaveSession();
        } catch (error) {
            logger.warn('Failed to leave collaboration session:', error);
        } finally {
            setIsLeaving(false);
        }
    };

    const handleConfirmRemovePeer = async () => {
        if (!activePendingRemoval) {
            return;
        }
        setIsRemovingPeer(true);
        try {
            await removePeerFromSession(activePendingRemoval.id);
        } catch (error) {
            logger.warn('Failed to remove peer from session:', error);
        } finally {
            setIsRemovingPeer(false);
            setPeerPendingRemoval(null);
        }
    };

    const statusIcon = (() => {
        if (state.connectionStatus === 'connected') {
            return <Wifi className="size-3 text-[var(--color-state-success)]" />;
        }
        if (state.connectionStatus === 'connecting') {
            return <Loader2 className="size-3 animate-spin text-[var(--color-state-warning)]" />;
        }
        if (state.connectionStatus === 'error') {
            return <WifiOff className="size-3 text-[var(--color-state-danger)]" />;
        }
        return <WifiOff className="size-3 text-muted-foreground" />;
    })();

    const statusLabel = (() => {
        if (state.connectionStatus === 'connected') {
            return `Collaborating \u00B7 ${state.peers.filter((param) => param.isConnected).length + 1} people`;
        }
        if (state.connectionStatus === 'connecting') {
            return 'Connecting...';
        }
        if (state.connectionStatus === 'error') {
            return state.error ?? 'Connection error';
        }
        return 'Not connected';
    })();

    // A quarantined peer stays in the peer list, connected, with live
    // presence — the divergence is invisible unless it is said out loud, and
    // it lasts until that peer is gone, so this row is not part of the
    // transient error slot and nothing routine takes it down.
    const quarantinedPeerLabel = (() => {
        if (state.quarantinedPeerIds.length === 0) {
            return null;
        }
        const names = state.quarantinedPeerIds.map(
            (peerId) => state.peers.find((peer) => peer.id === peerId)?.name ?? 'a peer'
        );
        return `Stopped syncing with ${names.join(', ')} — their changes could not be applied after repeated attempts. Have them rejoin the session.`;
    })();

    return (
        <DawUtilityPanel
            className="absolute right-2 top-10 z-40 w-72"
            role="dialog"
            aria-label="Collaborate"
            tabIndex={-1}
            onKeyDown={handlePanelKeyDown}
        >
            {/* Header */}
            <DawHeaderBand
                className="rounded-t-lg px-3 py-2"
                startSlot={<Users className="size-3.5 text-muted-foreground" />}
                title="Collaborate"
                titleClassName="text-xs font-medium normal-case tracking-normal text-text-name"
                actions={
                    <Button variant="ghost" size="icon-xs" onClick={closeCollaborationPanel} aria-label="Close">
                        <X className="size-3" />
                    </Button>
                }
            />
            <Stack gap={3} className="p-3">
                {/* Status */}
                <CollaborationStatusRow icon={statusIcon} label={statusLabel} />

                {state.isEnabled ? (
                    <>
                        {/* Peer list */}
                        {state.peers.length > 0 ? (
                            <CollaborationBlock
                                title="Peers"
                                description="Everyone currently connected to the shared session."
                                className="max-h-40 overflow-y-auto"
                            >
                                <Stack gap={1}>
                                    {state.peers.map((peer) => (
                                        <PeerPresenceRow
                                            key={peer.id}
                                            name={peer.name}
                                            color={peer.color}
                                            isConnected={peer.isConnected}
                                            isHost={peer.isHost}
                                            syncHealth={peer.syncHealth}
                                            onRemove={
                                                state.isHost && !peer.isHost
                                                    ? () => setPeerPendingRemoval({ id: peer.id, name: peer.name })
                                                    : undefined
                                            }
                                        />
                                    ))}
                                </Stack>
                                {activePendingRemoval ? (
                                    <Stack
                                        gap={1}
                                        className="mt-1.5 rounded-md border border-white/10 bg-black/30 p-2 text-[11px]"
                                    >
                                        <p className="text-foreground/90">
                                            Remove {activePendingRemoval.name} from this session? Their past edits and
                                            their local copy of the project will remain.
                                        </p>
                                        <Row gap={1} justify="end">
                                            <Button
                                                variant="ghost"
                                                size="xs"
                                                onClick={() => setPeerPendingRemoval(null)}
                                                disabled={isRemovingPeer}
                                            >
                                                Cancel
                                            </Button>
                                            <Button
                                                variant="destructive"
                                                size="xs"
                                                onClick={handleConfirmRemovePeer}
                                                disabled={isRemovingPeer}
                                            >
                                                Remove
                                            </Button>
                                        </Row>
                                    </Stack>
                                ) : null}
                            </CollaborationBlock>
                        ) : null}

                        {/* Host controls: invite methods */}
                        {state.isHost ? (
                            <CollaborationBlock
                                title="Invite"
                                description="Generate an invite, share it, then accept the join answer."
                                className="flex flex-col gap-1.5"
                            >
                                <DawUtilityNotice className="px-2.5 py-2 text-[10px] text-foreground/80">
                                    Whoever joins with an invite can change and delete anything in the project.
                                </DawUtilityNotice>
                                <Row align="stretch" gap={1}>
                                    <Button
                                        variant="default"
                                        size="xs"
                                        onClick={handleGenerateInvite}
                                        disabled={isGeneratingInvite}
                                        className="flex-1 gap-1"
                                    >
                                        {isGeneratingInvite ? (
                                            <Loader2 className="size-3 animate-spin" />
                                        ) : (
                                            <Copy className="size-3" />
                                        )}
                                        {isGeneratingInvite ? (
                                            <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>Gathering...</span>
                                        ) : (
                                            'Copy Invite'
                                        )}
                                    </Button>
                                    <Button
                                        variant="default"
                                        size="xs"
                                        onClick={handleShowQr}
                                        disabled={isGeneratingInvite}
                                        className="gap-1"
                                    >
                                        <QrCode className="size-3" />
                                        QR
                                    </Button>
                                </Row>
                                <DawUtilityNotice className="px-2.5 py-2 text-[10px] text-muted-foreground/60">
                                    Wait for each person to accept before inviting the next.
                                </DawUtilityNotice>

                                {/* QR code display */}
                                {showQr && inviteString ? <QrInvite inviteString={inviteString} /> : null}

                                {/* Invite text (if generated but QR not shown) */}
                                {inviteString && !showQr ? (
                                    <InviteCodeRow
                                        value={inviteString}
                                        copied={copiedInvite}
                                        onCopy={handleCopyInvite}
                                    />
                                ) : null}

                                {/* Accept answer from joiner */}
                                <DawCompactInput
                                    value={answerString}
                                    onChange={(event) => setAnswerString(event.target.value)}
                                    placeholder="Paste answer here"
                                    className="font-code"
                                />
                                <Button
                                    variant="default"
                                    size="xs"
                                    onClick={handleAcceptAnswer}
                                    disabled={!answerString.trim()}
                                    className="w-full"
                                >
                                    Accept Answer
                                </Button>
                            </CollaborationBlock>
                        ) : null}

                        {/* Joiner: show answer to copy back */}
                        {joinAnswer ? (
                            <CollaborationBlock
                                title="Share back"
                                description="Send this answer to the host so they can complete the connection."
                                className="flex flex-col gap-1.5"
                            >
                                <InviteCodeRow value={joinAnswer} copied={copiedAnswer} onCopy={handleCopyAnswer} />
                            </CollaborationBlock>
                        ) : null}

                        <Button
                            variant="default"
                            size="xs"
                            onClick={handleLeave}
                            disabled={isLeaving}
                            className="w-full gap-1"
                        >
                            {isLeaving ? <Loader2 className="size-3 animate-spin" /> : null}
                            {isLeaving ? (
                                <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>Leaving...</span>
                            ) : (
                                'Leave Session'
                            )}
                        </Button>
                    </>
                ) : (
                    <>
                        {/* Start Session */}
                        <CollaborationBlock
                            title="Start session"
                            description="Host a live editing room from this machine."
                            className="flex flex-col gap-1.5"
                        >
                            <DawCompactInput
                                value={hostName}
                                onChange={(event) => setHostName(event.target.value)}
                                placeholder="Your name"
                            />
                            <Button
                                variant="default"
                                size="xs"
                                onClick={handleCreate}
                                disabled={isCreating}
                                className="w-full gap-1"
                            >
                                {isCreating ? <Loader2 className="size-3 animate-spin" /> : null}
                                {isCreating ? (
                                    <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>Starting...</span>
                                ) : (
                                    'Start Session'
                                )}
                            </Button>
                        </CollaborationBlock>

                        {/* Join Session */}
                        <CollaborationBlock
                            title="Join session"
                            description="Paste an invite from the host and create your answer."
                            className="flex flex-col gap-1.5"
                        >
                            <DawCompactInput
                                value={joinName}
                                onChange={(event) => setJoinName(event.target.value)}
                                placeholder="Your name"
                            />
                            <DawCompactInput
                                value={joinInvite}
                                onChange={(event) => setJoinInvite(event.target.value)}
                                placeholder="Paste invite"
                                className="font-code"
                            />
                            <Button
                                variant="default"
                                size="xs"
                                onClick={handleJoin}
                                disabled={!joinInvite.trim() || isJoining}
                                className="w-full gap-1"
                            >
                                {isJoining ? <Loader2 className="size-3 animate-spin" /> : null}
                                {isJoining ? (
                                    <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>Gathering...</span>
                                ) : (
                                    'Join Session'
                                )}
                            </Button>
                        </CollaborationBlock>
                    </>
                )}

                {quarantinedPeerLabel ? (
                    <CollaborationStatusRow
                        icon={<WifiOff className="size-3 text-[var(--color-state-danger)]" />}
                        label={quarantinedPeerLabel}
                        tone="danger"
                    />
                ) : null}

                {state.error ? (
                    <CollaborationStatusRow
                        icon={<WifiOff className="size-3 text-[var(--color-state-danger)]" />}
                        label={state.error}
                        tone="danger"
                    />
                ) : null}
            </Stack>
        </DawUtilityPanel>
    );
};
