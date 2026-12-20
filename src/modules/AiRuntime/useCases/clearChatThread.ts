import { creativeThreadSessionMirror } from '../repositories/creativeThreadSessionMirror';
import { clearChatMessages } from '../stores/chatStore';

/** Clear the visible thread and its retained creative context together. */
export function clearChatThread(): void {
    creativeThreadSessionMirror.clear();
    clearChatMessages();
}
