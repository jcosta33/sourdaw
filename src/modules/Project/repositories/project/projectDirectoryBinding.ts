const DATABASE = 'sourdaw-project-directory-bindings';
const STORE = 'directories';

const cachedRoots = new Map<string, FileSystemDirectoryHandle>();
const invalidatedProjectIds = new Set<string>();
const rootCacheGenerations = new Map<string, number>();
/** Advanced whenever the link the next start reopens is set or cleared. */
let lastLinkGeneration = 0;

function advanceRootCacheGeneration(projectId: string): void {
    rootCacheGenerations.set(projectId, (rootCacheGenerations.get(projectId) ?? 0) + 1);
}

export type ProjectDirectoryBinding = {
    projectId: string;
    recentKey: string;
    root: FileSystemDirectoryHandle;
};

function openDatabase(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DATABASE, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onerror = () => reject(request.error ?? new Error('Project directory bindings could not be opened'));
        request.onblocked = () => reject(new Error('Project directory bindings upgrade was blocked'));
        request.onsuccess = () => {
            request.result.onversionchange = () => request.result.close();
            resolve(request.result);
        };
    });
}

function isDirectoryHandle(value: unknown): value is FileSystemDirectoryHandle {
    return (
        typeof value === 'object' &&
        value !== null &&
        'kind' in value &&
        value.kind === 'directory' &&
        'getDirectoryHandle' in value &&
        typeof value.getDirectoryHandle === 'function' &&
        'queryPermission' in value &&
        typeof value.queryPermission === 'function'
    );
}

function bindingNamesProjectOrRecent(value: unknown, projectId: string, recentKey: string): boolean {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    return (
        ('projectId' in value && value.projectId === projectId) ||
        ('recentKey' in value && value.recentKey === recentKey)
    );
}

/** The binding is private browser state, never part of the shared project document. */
async function loadProjectDirectoryRoot(projectId: string): Promise<FileSystemDirectoryHandle | null> {
    if (invalidatedProjectIds.has(projectId)) {
        return null;
    }
    const cached = cachedRoots.get(projectId);
    if (cached) {
        return cached;
    }
    if (!globalThis.indexedDB) {
        throw new Error('Project directory bindings are unavailable');
    }
    const generation = rootCacheGenerations.get(projectId);
    const database = await openDatabase();
    try {
        const value = await new Promise<unknown>((resolve, reject) => {
            const transaction = database.transaction(STORE, 'readonly');
            const request = transaction.objectStore(STORE).get(projectId);
            transaction.oncomplete = () => resolve(request.result);
            transaction.onabort = () => reject(transaction.error ?? new Error('Project directory binding read failed'));
        });
        // A folder selected or cleared during this read owns the live cache,
        // even when this earlier readonly transaction still sees the old root.
        if (rootCacheGenerations.get(projectId) !== generation) {
            return cachedProjectDirectoryRoot(projectId);
        }
        if (value === undefined) {
            return null;
        }
        if (!isDirectoryHandle(value)) {
            throw new Error('Project directory binding is invalid');
        }
        cachedRoots.set(projectId, value);
        return value;
    } finally {
        database.close();
    }
}

async function loadProjectDirectoryBinding(key: string): Promise<ProjectDirectoryBinding | null> {
    if (typeof window === 'undefined' || typeof window.showDirectoryPicker !== 'function') {
        return null;
    }
    const database = await openDatabase();
    try {
        const value = await new Promise<unknown>((resolve, reject) => {
            const transaction = database.transaction(STORE, 'readonly');
            const request = transaction.objectStore(STORE).get(key);
            transaction.oncomplete = () => resolve(request.result);
            transaction.onabort = () => reject(transaction.error ?? new Error('Project directory binding read failed'));
        });
        if (value === undefined) {
            return null;
        }
        if (
            typeof value !== 'object' ||
            value === null ||
            !('projectId' in value) ||
            typeof value.projectId !== 'string' ||
            !('recentKey' in value) ||
            typeof value.recentKey !== 'string' ||
            !('root' in value) ||
            !isDirectoryHandle(value.root)
        ) {
            throw new Error('Project directory binding is invalid');
        }
        if (key === 'last' && invalidatedProjectIds.has(value.projectId)) {
            return null;
        }
        return { projectId: value.projectId, recentKey: value.recentKey, root: value.root };
    } finally {
        database.close();
    }
}

async function clearLastProjectDirectoryBinding(projectId?: string): Promise<void> {
    if (typeof window === 'undefined' || typeof window.showDirectoryPicker !== 'function') {
        return;
    }
    if (projectId) {
        advanceRootCacheGeneration(projectId);
        cachedRoots.delete(projectId);
        invalidatedProjectIds.add(projectId);
    }
    lastLinkGeneration += 1;
    const database = await openDatabase();
    try {
        await new Promise<void>((resolve, reject) => {
            const transaction = database.transaction(STORE, 'readwrite');
            transaction.objectStore(STORE).delete('last');
            if (projectId) {
                transaction.objectStore(STORE).delete(projectId);
            }
            transaction.oncomplete = () => resolve();
            transaction.onabort = () =>
                reject(transaction.error ?? new Error('Last project directory binding could not be cleared'));
        });
    } finally {
        database.close();
    }
}

async function writeLinks(write: (store: IDBObjectStore) => void): Promise<void> {
    const database = await openDatabase();
    try {
        await new Promise<void>((resolve, reject) => {
            const transaction = database.transaction(STORE, 'readwrite');
            write(transaction.objectStore(STORE));
            transaction.oncomplete = () => resolve();
            transaction.onabort = () =>
                reject(transaction.error ?? new Error('Project directory bindings could not be changed'));
        });
    } finally {
        database.close();
    }
}

/** Take one project out of the live cache, and return what puts it back unless it changed since. */
function forgetCachedRoot(projectId: string): { root: FileSystemDirectoryHandle | undefined; restore: () => boolean } {
    const root = cachedRoots.get(projectId);
    const wasInvalidated = invalidatedProjectIds.has(projectId);
    advanceRootCacheGeneration(projectId);
    const generation = rootCacheGenerations.get(projectId);
    cachedRoots.delete(projectId);
    invalidatedProjectIds.add(projectId);
    function restore(): boolean {
        if (rootCacheGenerations.get(projectId) !== generation) {
            return false;
        }
        if (root) {
            cachedRoots.set(projectId, root);
        }
        if (!wasInvalidated) {
            invalidatedProjectIds.delete(projectId);
        }
        return true;
    }
    return { root, restore };
}

type DetachedProjectDirectoryLinks = {
    /** True when a folder was linked to the project id or to its Recent entry. */
    removedProjectLink: boolean;
    restore: () => Promise<void>;
};

/**
 * Drop every folder link that would take a project to a folder: its id's, its Recent entry's and
 * the one the next start reopens. `restore` puts each back unless something newer took its place.
 */
async function detachProjectDirectoryLinks(
    projectId: string,
    recentKey: string
): Promise<DetachedProjectDirectoryLinks> {
    if (typeof window === 'undefined' || typeof window.showDirectoryPicker !== 'function') {
        return { removedProjectLink: false, restore: () => Promise.resolve() };
    }
    const recentLinkKey = `recent:${recentKey}`;
    const cached = forgetCachedRoot(projectId);
    lastLinkGeneration += 1;
    const lastGeneration = lastLinkGeneration;
    const previous = new Map<string, unknown>();
    try {
        await writeLinks((store) => {
            for (const key of [projectId, recentLinkKey]) {
                const request = store.get(key);
                request.onsuccess = () => {
                    if (request.result !== undefined) {
                        previous.set(key, request.result);
                        store.delete(key);
                    }
                };
            }
            const last = store.get('last');
            last.onsuccess = () => {
                if (!bindingNamesProjectOrRecent(last.result, projectId, recentKey)) {
                    return;
                }
                previous.set('last', last.result);
                store.delete('last');
            };
        });
    } catch (error) {
        cached.restore();
        throw error;
    }

    async function restore(): Promise<void> {
        const isIdUntouched = cached.restore();
        await writeLinks((store) => {
            for (const [key, value] of previous) {
                const isSuperseded =
                    (key === 'last' && lastLinkGeneration !== lastGeneration) || (key === projectId && !isIdUntouched);
                if (isSuperseded) {
                    continue;
                }
                const request = store.get(key);
                request.onsuccess = () => {
                    if (request.result === undefined) {
                        store.put(value, key);
                    }
                };
            }
        });
    }

    const removedProjectLink = cached.root !== undefined || previous.has(projectId) || previous.has(recentLinkKey);
    return { removedProjectLink, restore };
}

function cachedProjectDirectoryRoot(projectId: string): FileSystemDirectoryHandle | null {
    return invalidatedProjectIds.has(projectId) ? null : (cachedRoots.get(projectId) ?? null);
}

/** Forget any cached folder handle for this session without touching durable bookmarks. */
function forgetProjectDirectoryRootForSession(projectId: string): void {
    advanceRootCacheGeneration(projectId);
    cachedRoots.delete(projectId);
    invalidatedProjectIds.add(projectId);
}

/**
 * Seed the live cache from a durable binding read at boot. The bookmark already owns this folder,
 * so the first explicit Save must reuse it instead of asking again.
 */
function rememberProjectDirectoryRoot(projectId: string, root: FileSystemDirectoryHandle): void {
    invalidatedProjectIds.delete(projectId);
    cachedRoots.set(projectId, root);
}

async function bindProjectDirectoryRoot(
    projectId: string,
    root: FileSystemDirectoryHandle,
    recentKey: string
): Promise<void> {
    if (!isDirectoryHandle(root)) {
        throw new Error('Selected project directory is invalid');
    }
    // The selected folder already owns the committed project at this point.
    // A failed private bookmark write must never send the next Save to an older
    // folder with the same project id in this live session.
    advanceRootCacheGeneration(projectId);
    cachedRoots.set(projectId, root);
    invalidatedProjectIds.add(projectId);
    lastLinkGeneration += 1;
    const database = await openDatabase();
    try {
        await new Promise<void>((resolve, reject) => {
            const transaction = database.transaction(STORE, 'readwrite');
            transaction.objectStore(STORE).put(root, projectId);
            const binding: ProjectDirectoryBinding = { projectId, recentKey, root };
            transaction.objectStore(STORE).put(binding, `recent:${recentKey}`);
            transaction.objectStore(STORE).put(binding, 'last');
            transaction.oncomplete = () => resolve();
            transaction.onabort = () =>
                reject(transaction.error ?? new Error('Project directory binding write failed'));
        });
        invalidatedProjectIds.delete(projectId);
    } finally {
        database.close();
    }
}

/** Call during a user gesture, before Save's first await. */
function beginProjectDirectorySelection(): Promise<FileSystemDirectoryHandle> {
    if (!('showDirectoryPicker' in window)) {
        throw new Error('Project folder selection is unavailable');
    }
    return window.showDirectoryPicker({ mode: 'readwrite' });
}

async function openProjectDirectory(
    root: FileSystemDirectoryHandle,
    projectId: string,
    create: boolean,
    permissionMode?: 'read' | 'readwrite'
): Promise<FileSystemDirectoryHandle> {
    const mode = permissionMode ?? (create ? 'readwrite' : 'read');
    let permission = await root.queryPermission({ mode });
    if (permission === 'prompt') {
        // A handle restored from a previous session loses its grant; the user's
        // click that led here is the gesture the browser needs to re-ask.
        try {
            permission = await root.requestPermission({ mode });
        } catch {
            permission = 'denied';
        }
    }
    if (permission !== 'granted') {
        throw new Error('Project folder permission is unavailable');
    }
    if (root.name === projectId) {
        return root;
    }
    const projects = await root.getDirectoryHandle('projects', { create });
    return projects.getDirectoryHandle(projectId, { create });
}

export const projectDirectoryBinding = {
    loadProjectDirectoryRoot,
    loadProjectDirectoryBinding,
    clearLastProjectDirectoryBinding,
    detachProjectDirectoryLinks,
    cachedProjectDirectoryRoot,
    forgetProjectDirectoryRootForSession,
    rememberProjectDirectoryRoot,
    bindProjectDirectoryRoot,
    beginProjectDirectorySelection,
    openProjectDirectory,
};
