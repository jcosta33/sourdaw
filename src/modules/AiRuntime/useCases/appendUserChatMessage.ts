import { type ChatMessage } from '../models/Chat';
import { creativeThreadSessionMirror } from '../repositories/creativeThreadSessionMirror';
import { appendChatMessage, chatStore } from '../stores/chatStore';

/** Age the saved creative context once for each user turn that joins the chat. */
export function appendUserChatMessage(message: ChatMessage & { role: 'user' }): void {
    if (!chatStore.value) {
        return;
    }
    creativeThreadSessionMirror.age();
    appendChatMessage(message);
}
