import { type SafeStartPromptState } from '../../models/SafeStartPrompt';
import { safeStartPromptStore } from '../../stores/safeStartStore';

/** Publish the safe-start prompt so AppShell presents the recovery/boot choices before loading. */
export function showSafeStartPrompt(prompt: SafeStartPromptState): void {
    safeStartPromptStore.set(prompt);
}
