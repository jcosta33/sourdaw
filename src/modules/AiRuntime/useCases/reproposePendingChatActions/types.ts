import { type ChatActionConfirmationStatus } from '../../models/Chat';

export type ReproposePendingChatActionsInput = {
    confirmationId: string;
    selectedIntentGroupIds?: readonly string[];
};

export type ReproposePendingChatActionsResult =
    | {
          status: 'reproposed';
          confirmationId: string;
          supersededConfirmationId: string;
          includedIntentGroupIds: string[];
      }
    | { status: 'missing' }
    | { status: 'not_pending'; currentStatus: ChatActionConfirmationStatus }
    | { status: 'rejected'; reason: string }
    | { status: 'conflicted'; reason: string };
