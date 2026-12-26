import { PRESET_ACTIONS } from '../../models/PresetActions/Registry';

function normalizeCommandText(value: string): string {
    return value.trim().toLocaleLowerCase().replaceAll(/\s+/gu, ' ');
}

/**
 * Returns true when the prompt does not exactly match a deterministic preset command label or alias
 * and will therefore route to the LLM planner.
 */
export function isComplexPrompt(normalized: string): boolean {
    const command = normalizeCommandText(normalized);
    if (command.length === 0) {
        return false;
    }
    return !PRESET_ACTIONS.some((preset) =>
        [preset.label, ...(preset.commandAliases ?? [])].some(
            (candidate) => normalizeCommandText(candidate) === command
        )
    );
}
