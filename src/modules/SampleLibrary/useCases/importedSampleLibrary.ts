import { createImportedSampleStorage } from '../repositories/libraryPersistence/importedSampleStorage';

export function importedSampleLibrary() {
    const storage = createImportedSampleStorage();
    return {
        async import(file: File, durationSeconds: number) {
            const row = {
                id: `imported:${crypto.randomUUID()}`,
                filename: file.name,
                durationSeconds,
                importedAt: Date.now(),
                source: file.slice(0, file.size, file.type),
            };
            await storage.save(row);
            return { id: row.id, filename: row.filename, durationSeconds: row.durationSeconds };
        },
        async list() {
            const result = await storage.list();
            return {
                rows: result.rows.map(({ id, filename, durationSeconds }) => ({ id, filename, durationSeconds })),
                unreadableCount: result.unreadableCount,
            };
        },
        async read(id: string): Promise<File | null> {
            const row = await storage.get(id);
            if (!row) {
                return null;
            }
            return new File([row.source], row.filename, { type: row.source.type });
        },
        async remove(id: string): Promise<void> {
            await storage.remove(id);
        },
    };
}
