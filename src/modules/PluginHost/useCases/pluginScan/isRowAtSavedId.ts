/** Whether the saved id names this row, by its row id or its descriptor id. */
export function isRowAtSavedId(plugin: { id: string; descriptor_id?: string }, savedId: string): boolean {
    return plugin.id === savedId || plugin.descriptor_id === savedId;
}
