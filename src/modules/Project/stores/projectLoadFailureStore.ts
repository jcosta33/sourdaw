import { createStore } from '#/infra/store/createStore';

/**
 * Set when a project open destroyed the previous session and could not put a
 * project in its place — the CRDT authority was already replaced when the load
 * threw, so there is nothing to go back to.
 *
 * This is deliberately NOT expressed through `projectStore`'s transient flags.
 * `{ initialized: false, loading: false }` looks like "no project open" but does
 * not render as it mid-session: `AppShell` latches `launchReady` the first time
 * a project opens and never re-reveals the launch screen again (resetting that
 * latch is the change any return-to-launch flow must make). With no overlay and
 * no launch screen, those flags put the user in the full editor over an empty
 * `Untitled Project` — the exact "keep working while their real project is gone"
 * outcome this whole path is trying to prevent. A dedicated surface renders on
 * its own terms instead.
 *
 * Transient and session-scoped: never persisted, never projected into the CRDT.
 */
export type ProjectStartupFolderFailureReason = 'permission-needed' | 'folder-missing' | 'folder-damaged';

export type ProjectStartupFolderFailure = {
    reason: ProjectStartupFolderFailureReason;
    folderName: string;
    hasUsableBrowserCopy: boolean;
};

export type ProjectLoadFailureState = {
    /** What the user is told. */
    message: string;
    /** Name of the project whose open failed. */
    projectName: string;
    /** Canonical ID of the failed project, when known, for automatic backup recovery. */
    projectId?: string;
    /** Set when startup could not reopen the project's remembered folder. */
    startupFolder?: ProjectStartupFolderFailure;
};

export const projectLoadFailureStore = createStore<ProjectLoadFailureState | null>({
    initialData: null,
});
