import { type KeyboardEvent, type ReactElement } from 'react';

import { useStore } from '#/infra/store/useStore';
import { workspaceStore } from '#/modules/WorkspaceShell/stores';
import { closeCollaborationPanel } from '#/modules/WorkspaceShell/useCases';
import { cn } from '#/utils/Styles/cn';

import { type CollaborationState, type RemovedPeerRecovery } from '../../models/CollaborationTypes';
import { preJoinRecoveryStore } from '../../stores/preJoinRecoveryStore';
import { dismissRemovedPeerRecovery } from '../../useCases/collaboration/dismissRemovedPeerRecovery';
import { CollaborationStatusRow } from '../components/CollaborationStatusRow';
import { PeerListBlock } from '../components/PeerListBlock';
import { RemovedPeerRecoveryBlock } from '../components/RemovedPeerRecoveryBlock';
import {
    deriveCollaborationStatus,
    deriveLeaveNote,
    deriveWirePeople,
    formatCollaborationError,
    formatQuarantinedNotice,
    isGuestConnectionLost,
} from '../helpers/collaborationPanelModel';
import { useCollaborationPanelController } from '../hooks/useCollaborationPanelController';
import { useCollaborationState } from '../hooks/useCollaborationState';

import {
    BeforeInvitingSection,
    GuestAnswerSection,
    HostInviteSection,
    LeaveSessionFooter,
} from './CollaborationPanelSections';

type CollaborationWorkspaceState = {
    collaborationPanelOpen: boolean;
};

const defaultWorkspaceState: CollaborationWorkspaceState = {
    collaborationPanelOpen: false,
};

const EMPTY_RECOVERIES: RemovedPeerRecovery[] = [];

const SVG_CLOSE_PATH = 'M4 4 12 12M12 4 4 12';
const SVG_FAIL_PATH = 'M1.9 8A6.1 6.1 0 1 0 14.1 8A6.1 6.1 0 1 0 1.9 8M5.8 5.8 10.2 10.2M10.2 5.8 5.8 10.2';

const CollaborationHeader = (): ReactElement => (
    <header className="flex h-12 shrink-0 items-center gap-0.5 pr-[9px] pl-4">
        <h1 className="flex-1 text-base leading-5 font-normal text-text-primary">Collaborate</h1>
        <button
            type="button"
            onClick={closeCollaborationPanel}
            aria-label="Close"
            title="Close"
            className={cn(
                'grid size-[26px] shrink-0 cursor-pointer place-items-center rounded-[4px] text-text-tertiary',
                'hover:text-text-primary focus-visible:outline-1 focus-visible:outline-offset-2',
                'focus-visible:outline-border-focus'
            )}
        >
            <svg
                className="block size-3.5 shrink-0 fill-none stroke-current"
                viewBox="0 0 16 16"
                strokeWidth={1.37}
                strokeLinejoin="round"
                aria-hidden="true"
            >
                <path d={SVG_CLOSE_PATH} />
            </svg>
        </button>
    </header>
);

const AlertBanner = ({ message }: { message: string }): ReactElement => (
    <>
        <div className="collab-hair" />
        <p role="alert" className="flex items-start gap-[10px] px-4 py-3 text-xs leading-[17px] text-text-primary">
            <span className="mt-px shrink-0 text-state-danger">
                <svg
                    className="block size-4 fill-none stroke-current"
                    viewBox="0 0 16 16"
                    strokeWidth={1.2}
                    strokeLinejoin="round"
                    aria-hidden="true"
                >
                    <path d={SVG_FAIL_PATH} />
                </svg>
            </span>
            <span className="min-w-0 text-pretty">{message}</span>
        </p>
    </>
);

type CollaborationEnabledBodyProps = {
    isHost: boolean;
    hasPeers: boolean;
    people: ReturnType<typeof deriveWirePeople>;
    showGuestAnswer: boolean;
    guestLost: boolean;
    leaveNote: string;
    controller: ReturnType<typeof useCollaborationPanelController>;
};

const CollaborationEnabledBody = ({
    isHost,
    hasPeers,
    people,
    showGuestAnswer,
    guestLost,
    leaveNote,
    controller,
}: CollaborationEnabledBodyProps): ReactElement => {
    let hostInvite: ReactElement | null = null;
    if (isHost) {
        hostInvite = (
            <HostInviteSection
                hasPeers={hasPeers}
                inviteString={controller.inviteString}
                showQr={controller.showQr}
                copiedInvite={controller.copiedInvite}
                answerString={controller.answerString}
                isGeneratingInvite={controller.isGeneratingInvite}
                onGenerateInvite={controller.handleGenerateInvite}
                onShowQr={controller.handleShowQr}
                onCopyInvite={controller.handleCopyInvite}
                onAnswerChange={controller.setAnswerString}
                onAcceptAnswer={controller.handleAcceptAnswer}
            />
        );
    }

    let guestAnswer: ReactElement | null = null;
    if (showGuestAnswer) {
        guestAnswer = (
            <GuestAnswerSection
                hostName={controller.hostPeerName}
                joinAnswer={controller.joinAnswer}
                copiedAnswer={controller.copiedAnswer}
                onCopyAnswer={controller.handleCopyAnswer}
            />
        );
    }

    return (
        <>
            <PeerListBlock people={people} isHost={isHost} onRemovePeer={controller.handleRemovePeer} />
            {hostInvite}
            {guestAnswer}
            <LeaveSessionFooter
                guestLost={guestLost}
                isLeaving={controller.isLeaving}
                leaveNote={leaveNote}
                onLeave={controller.handleLeave}
            />
        </>
    );
};

function handlePanelKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if (event.key === 'Escape') {
        event.stopPropagation();
        closeCollaborationPanel();
    }
}

function buildPanelViewModel(state: CollaborationState, joinAnswer: string) {
    const status = deriveCollaborationStatus(state);
    const guestLost = isGuestConnectionLost(state);
    const showPeople = state.isEnabled && (state.peers.length > 0 || !state.isHost);
    let people: ReturnType<typeof deriveWirePeople> = [];
    if (showPeople) {
        people = deriveWirePeople(state);
    }
    const showGuestAnswer =
        state.isEnabled &&
        !state.isHost &&
        state.connectionStatus === 'connecting' &&
        joinAnswer.length > 0;
    const quarantinedNotice = formatQuarantinedNotice(state);
    let inlineError: string | null = null;
    if (state.error !== null && !guestLost) {
        inlineError = formatCollaborationError(state.error);
    }

    return { status, guestLost, people, showGuestAnswer, quarantinedNotice, inlineError };
}

type CollaborationPanelContentProps = {
    state: CollaborationState;
    controller: ReturnType<typeof useCollaborationPanelController>;
    recoveries: readonly RemovedPeerRecovery[];
};

const CollaborationPanelContent = ({ state, controller, recoveries }: CollaborationPanelContentProps): ReactElement => {
    const viewModel = buildPanelViewModel(state, controller.joinAnswer);

    let body: ReactElement;
    if (state.isEnabled) {
        body = (
            <CollaborationEnabledBody
                isHost={state.isHost}
                hasPeers={state.peers.length > 0}
                people={viewModel.people}
                showGuestAnswer={viewModel.showGuestAnswer}
                guestLost={viewModel.guestLost}
                leaveNote={deriveLeaveNote(state)}
                controller={controller}
            />
        );
    } else {
        body = (
            <BeforeInvitingSection
                localName={controller.localName}
                joinInvite={controller.joinInvite}
                isCreating={controller.isCreating}
                isJoining={controller.isJoining}
                onLocalNameChange={controller.setLocalName}
                onJoinInviteChange={controller.setJoinInvite}
                onCreate={controller.handleCreate}
                onJoin={controller.handleJoin}
            />
        );
    }

    return (
        <section
            role="dialog"
            aria-label="Collaborate"
            data-bottom-right-window=""
            tabIndex={-1}
            onKeyDown={handlePanelKeyDown}
            className={cn(
                'collab-window absolute right-1.5 bottom-1.5 z-40 flex flex-col',
                'overflow-hidden text-xs leading-4 font-medium'
            )}
        >
            <CollaborationHeader />
            <CollaborationStatusRow
                dot={viewModel.status.dot}
                title={viewModel.status.title}
                subtitle={viewModel.status.subtitle}
            />
            {viewModel.inlineError !== null ? <AlertBanner message={viewModel.inlineError} /> : null}
            {body}
            <RemovedPeerRecoveryBlock
                recoveries={recoveries}
                openingPeerId={controller.openingRecoveryPeerId}
                onOpenPreJoinCopy={controller.handleOpenPreJoinCopy}
                onDismiss={dismissRemovedPeerRecovery}
            />
            {viewModel.quarantinedNotice !== null ? <AlertBanner message={viewModel.quarantinedNotice} /> : null}
        </section>
    );
};

export const CollaborationPanel = (): ReactElement | null => {
    const workspace = useStore(workspaceStore, defaultWorkspaceState);
    const recoveries = useStore(preJoinRecoveryStore, EMPTY_RECOVERIES);
    const state = useCollaborationState();
    const controller = useCollaborationPanelController(state);

    if (!workspace.collaborationPanelOpen) {
        return null;
    }

    return <CollaborationPanelContent state={state} controller={controller} recoveries={recoveries} />;
};
