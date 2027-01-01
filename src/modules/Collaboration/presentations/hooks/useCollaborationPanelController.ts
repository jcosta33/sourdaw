import { useState } from 'react';

import { logger } from '#/infra/logger/appLogger';

import { type CollaborationState } from '../../useCases/collaborationQueries';
import { acceptAnswer } from '../../useCases/collaboration/acceptAnswer';
import { createSession } from '../../useCases/collaboration/createSession';
import { generateInvite } from '../../useCases/collaboration/generateInvite';
import { joinSession } from '../../useCases/collaboration/joinSession';
import { leaveSession } from '../../useCases/collaboration/leaveSession';
import { openRemovedPeerPreJoinCopy } from '../../useCases/collaboration/openRemovedPeerPreJoinCopy';
import { removePeerFromSession } from '../../useCases/collaboration/removePeerFromSession';
import { findHostPeer } from '../helpers/collaborationPanelModel';
import { useClipboardFeedback } from './useClipboardFeedback';

function useSessionInviteControls() {
    const [inviteString, setInviteString] = useState('');
    const [showQr, setShowQr] = useState(false);
    const [answerString, setAnswerString] = useState('');
    const [isGeneratingInvite, setIsGeneratingInvite] = useState(false);
    const { copied: copiedInvite, copy: handleCopyInvite } = useClipboardFeedback(inviteString);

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
            setInviteString('');
            setShowQr(false);
        } catch (error) {
            logger.warn('Failed to accept answer:', error);
        }
    };

    const resetInviteState = () => {
        setInviteString('');
        setShowQr(false);
        setAnswerString('');
    };

    return {
        inviteString,
        showQr,
        answerString,
        isGeneratingInvite,
        copiedInvite,
        setAnswerString,
        handleGenerateInvite,
        handleShowQr,
        handleAcceptAnswer,
        handleCopyInvite,
        resetInviteState,
    };
}

function usePreJoinRecoveryControl() {
    const [openingRecoveryPeerId, setOpeningRecoveryPeerId] = useState<string | null>(null);

    const handleOpenPreJoinCopy = async (peerId: string) => {
        if (openingRecoveryPeerId !== null) {
            return;
        }
        setOpeningRecoveryPeerId(peerId);
        try {
            await openRemovedPeerPreJoinCopy(peerId);
        } catch (error) {
            logger.warn('Failed to open pre-join recovery copy:', error);
        } finally {
            setOpeningRecoveryPeerId((current) => (current === peerId ? null : current));
        }
    };

    const handleRemovePeer = async (peerId: string) => {
        try {
            await removePeerFromSession(peerId);
        } catch (error) {
            logger.warn('Failed to remove peer from session:', error);
        }
    };

    return { openingRecoveryPeerId, handleOpenPreJoinCopy, handleRemovePeer };
}

export function useCollaborationPanelController(state: CollaborationState) {
    const [localName, setLocalName] = useState('');
    const [joinInvite, setJoinInvite] = useState('');
    const [joinAnswer, setJoinAnswer] = useState('');
    const { copied: copiedAnswer, copy: handleCopyAnswer } = useClipboardFeedback(joinAnswer);
    const [isCreating, setIsCreating] = useState(false);
    const [isJoining, setIsJoining] = useState(false);
    const [isLeaving, setIsLeaving] = useState(false);
    const invite = useSessionInviteControls();
    const recovery = usePreJoinRecoveryControl();

    const handleCreate = async () => {
        setIsCreating(true);
        try {
            await createSession(localName.trim() || 'Host');
        } catch (error) {
            logger.warn('Failed to create collaboration session:', error);
        } finally {
            setIsCreating(false);
        }
    };

    const handleJoin = async () => {
        setIsJoining(true);
        try {
            const answer = await joinSession(joinInvite.trim(), localName.trim() || 'Peer');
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
            invite.resetInviteState();
            setJoinAnswer('');
        } catch (error) {
            logger.warn('Failed to leave collaboration session:', error);
        } finally {
            setIsLeaving(false);
        }
    };

    return {
        localName,
        setLocalName,
        joinInvite,
        setJoinInvite,
        joinAnswer,
        copiedAnswer,
        handleCopyAnswer,
        isCreating,
        isJoining,
        isLeaving,
        handleCreate,
        handleJoin,
        handleLeave,
        hostPeerName: findHostPeer(state)?.name,
        ...invite,
        ...recovery,
    };
}
