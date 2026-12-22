/** What a slot whose plugin stopped responding tells the user. */
export function pluginUnresponsiveMessage(pluginName: string | undefined): string {
    return `${pluginName ?? 'This plugin'} stopped responding; it is silent until it answers again or is reloaded.`;
}
