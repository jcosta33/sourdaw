import {
    type Dispatch,
    type DragEvent,
    type SetStateAction,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { getBranchesLostOnReplacement } from '#/modules/CrdtDocument/useCases';
import { pickAndImportDawProject } from '#/modules/DawInterchange/useCases';
import { disarmPluginSafeStartForNextSwitch, setPluginSafeStartPolicy } from '#/modules/PluginHost/useCases';
import { projectLoadFailureStore } from '#/modules/Project/stores';
import {
    confirmBranchLoss,
    createFromTemplate,
    getRecentProjects,
    getTemplates,
    listStoredProjects,
    loadRecentProject,
    newProject,
    offerBackupRecoveryForFailedOpen,
} from '#/modules/Project/useCases';
import { ensureTrackStrips } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { onDialogOpenAllProjects } from '../../../useCases/dialogs/onDialogOpenAllProjects';
import { importDroppedLaunchFiles } from '../../../useCases/importDroppedLaunchFiles';
import { beginSafeStartProjectOpen } from '../../../useCases/safeStart/beginSafeStartProjectOpen';
import { endSafeStartProjectOpen } from '../../../useCases/safeStart/endSafeStartProjectOpen';

import {
    getRecentRowId,
    PROJECT_ACTIVATION_FAILURE_MESSAGE,
    RECENT_PROJECTS_LIMIT,
    UNSUPPORTED_DROP_MESSAGE,
    type LaunchView,
    type ReadableStoredProject,
    type RecentProject,
    type StoredProject,
} from './launchShared';

const STORED_PROJECTS_LOAD_ERROR = 'Could not load stored projects. Please try again.';

type LaunchTemplate = ReturnType<typeof getTemplates>[number];

type LaunchProjectActionsInput = {
    templates: LaunchTemplate[];
    openWithoutPlugins: boolean;
    setOpeningKey: Dispatch<SetStateAction<string | null>>;
    setView: Dispatch<SetStateAction<LaunchView>>;
    setLoadingName: Dispatch<SetStateAction<string>>;
    setRecentProjects: Dispatch<SetStateAction<RecentProject[]>>;
};

type LaunchProjectActions = {
    handleNewProject: () => void;
    handleRecentProjectSelect: (entry: RecentProject, options?: { withoutPlugins?: boolean }) => void;
    handleStoredProjectSelect: (entry: ReadableStoredProject, options?: { withoutPlugins?: boolean }) => void;
    handleTemplateSelect: (templateId: string) => void;
};

const refreshRecentProjects = (setRecentProjects: Dispatch<SetStateAction<RecentProject[]>>): void => {
    setRecentProjects(getRecentProjects().slice(0, RECENT_PROJECTS_LIMIT));
};

/**
 * Start a replacement from the launch screen once the user accepts what it
 * deletes. With nothing to delete it starts in the click handler itself, before
 * a shortcut can run; Cancel leaves the view as it was.
 */
const leaveThen = (replace: () => void): void => {
    if (getBranchesLostOnReplacement().lost.length === 0) {
        replace();
        return;
    }
    void (async () => {
        if ((await confirmBranchLoss()) === 'leave') {
            replace();
        }
    })();
};

type LoadLaunchProjectInput = {
    key: string;
    name: string;
    projectId?: string;
    ownerToken: number;
    isMounted: () => boolean;
    setRecentProjects: Dispatch<SetStateAction<RecentProject[]>>;
    setView: Dispatch<SetStateAction<LaunchView>>;
    onFailed: (key: string) => void;
    onSettled: () => void;
};

function hasProjectLoadFailure(): boolean {
    return projectLoadFailureStore.value !== null;
}

/**
 * Gives the focus back after a failed open: to the row it was chosen from, or to New Project when there is no
 * such row. It moves once the home view has drawn them again.
 */
const useFocusAfterFailedOpen = (): ((key: string) => void) => {
    // Held in an object, so that the same project failing twice moves the focus twice.
    const [failed, setFailed] = useState<{ key: string } | null>(null);

    // Before the dialog's focus trap sees the loading view gone, which would send the focus to the dialog first.
    useLayoutEffect(() => {
        if (failed === null) {
            return;
        }
        const row =
            document.getElementById(getRecentRowId(failed.key)) ?? document.getElementById('launch-new-project');
        row?.focus();
    }, [failed]);

    return (key) => setFailed({ key });
};

const resetLaunchHome = ({
    key,
    setRecentProjects,
    setView,
    onFailed,
}: Pick<LoadLaunchProjectInput, 'key' | 'setRecentProjects' | 'setView' | 'onFailed'>): void => {
    refreshRecentProjects(setRecentProjects);
    setView('home');
    onFailed(key);
};

const returnAfterFailedOpen = ({
    key,
    name,
    setRecentProjects,
    setView,
    onFailed,
}: Pick<LoadLaunchProjectInput, 'key' | 'name' | 'setRecentProjects' | 'setView' | 'onFailed'>): void => {
    notifyUser(`Failed to open "${name}"`, 'error');
    resetLaunchHome({ key, setRecentProjects, setView, onFailed });
};

async function handleLaunchFailedOpen({
    key,
    name,
    projectId,
    isMounted,
    setRecentProjects,
    setView,
    onFailed,
}: Omit<LoadLaunchProjectInput, 'ownerToken' | 'onSettled'>): Promise<boolean> {
    if (hasProjectLoadFailure()) {
        return false;
    }
    if (projectId) {
        const recovery = await offerBackupRecoveryForFailedOpen({
            projectId,
            projectName: name,
            mode: 'recovery',
            shouldContinue: isMounted,
        });
        if (!isMounted() || hasProjectLoadFailure()) {
            return false;
        }
        if (recovery === 'recovered') {
            notifyUser(`Opened a backup copy of "${name}".`, 'info');
            return true;
        }
        if (recovery === 'cancelled') {
            resetLaunchHome({ key, setRecentProjects, setView, onFailed });
            return false;
        }
    }
    returnAfterFailedOpen({ key, name, setRecentProjects, setView, onFailed });
    return false;
}

async function settleCommittedLaunchStrips(): Promise<void> {
    const strips = ensureTrackStrips({ collectExternalPluginActivations: true });
    if (strips.status === 'ready' && strips.externalPluginActivations.length > 0) {
        await Promise.allSettled(strips.externalPluginActivations);
    }
}

async function runLaunchProjectLoad({
    key,
    name,
    projectId,
    ownerToken,
    isMounted,
    setRecentProjects,
    setView,
    onFailed,
    onSettled,
}: LoadLaunchProjectInput): Promise<void> {
    let committed = false;
    try {
        await new Promise<void>((resolve) => setTimeout(resolve, 80));
        await beginSafeStartProjectOpen({ projectId, projectName: name });
        const outcome = await loadRecentProject(key);
        if (outcome === 'aborted' || !isMounted()) {
            return;
        }
        if (outcome === 'newer-version') {
            resetLaunchHome({ key, setRecentProjects, setView, onFailed });
            return;
        }
        if (outcome === 'failed') {
            committed = await handleLaunchFailedOpen({
                key,
                name,
                projectId,
                isMounted,
                setRecentProjects,
                setView,
                onFailed,
            });
            return;
        }
        if (outcome !== 'committed') {
            returnAfterFailedOpen({ key, name, setRecentProjects, setView, onFailed });
            return;
        }
        committed = true;
        await settleCommittedLaunchStrips();
    } catch {
        if (isMounted() && !hasProjectLoadFailure()) {
            returnAfterFailedOpen({ key, name, setRecentProjects, setView, onFailed });
        }
    } finally {
        disarmPluginSafeStartForNextSwitch({ ownerToken, resetToNormal: !committed });
        void endSafeStartProjectOpen();
        onSettled();
    }
}

async function runLaunchNewProject({
    openWithoutPlugins,
    setLoadingName,
    setView,
}: {
    openWithoutPlugins: boolean;
    setLoadingName: Dispatch<SetStateAction<string>>;
    setView: Dispatch<SetStateAction<LaunchView>>;
}): Promise<void> {
    const ownerToken = setPluginSafeStartPolicy(openWithoutPlugins ? { mode: 'skip-all' } : { mode: 'normal' });
    setLoadingName('New Project');
    setView('loading');
    let created = false;
    try {
        created = await newProject();
        if (!created) {
            notifyUser(PROJECT_ACTIVATION_FAILURE_MESSAGE, 'error');
            setView('home');
        }
    } finally {
        disarmPluginSafeStartForNextSwitch({ ownerToken, resetToNormal: !created });
    }
}

async function runLaunchTemplate({
    template,
    openWithoutPlugins,
    setLoadingName,
    setView,
}: {
    template: LaunchTemplate;
    openWithoutPlugins: boolean;
    setLoadingName: Dispatch<SetStateAction<string>>;
    setView: Dispatch<SetStateAction<LaunchView>>;
}): Promise<void> {
    const ownerToken = setPluginSafeStartPolicy(openWithoutPlugins ? { mode: 'skip-all' } : { mode: 'normal' });
    setLoadingName(template.name);
    setView('loading');
    await new Promise<void>((resolve) => setTimeout(resolve, 80));
    let created = false;
    try {
        created = await createFromTemplate(template.id);
        if (!created) {
            notifyUser(PROJECT_ACTIVATION_FAILURE_MESSAGE, 'error');
            setView('home');
        }
    } finally {
        disarmPluginSafeStartForNextSwitch({ ownerToken, resetToNormal: !created });
    }
}

const useLaunchProjectActions = ({
    templates,
    openWithoutPlugins,
    setOpeningKey,
    setView,
    setLoadingName,
    setRecentProjects,
}: LaunchProjectActionsInput): LaunchProjectActions => {
    const openingRef = useRef(false);
    const mountedRef = useRef(true);
    const focusAfterFailedOpen = useFocusAfterFailedOpen();

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const openProjectByKey = (key: string, name: string, projectId?: string, explicitWithoutPlugins = false): void => {
        if (openingRef.current) {
            return;
        }
        openingRef.current = true;
        const withoutPlugins = explicitWithoutPlugins || openWithoutPlugins;
        const ownerToken = setPluginSafeStartPolicy(withoutPlugins ? { mode: 'skip-all' } : { mode: 'normal' });
        setOpeningKey(key);
        setLoadingName(name);
        setView('loading');
        void runLaunchProjectLoad({
            key,
            name,
            projectId,
            ownerToken,
            isMounted: () => mountedRef.current,
            setRecentProjects,
            setView,
            onFailed: focusAfterFailedOpen,
            onSettled: () => {
                openingRef.current = false;
                if (mountedRef.current) {
                    setOpeningKey(null);
                }
            },
        });
    };

    const handleNewProject = (): void => {
        leaveThen(() => {
            void runLaunchNewProject({ openWithoutPlugins, setLoadingName, setView });
        });
    };

    const handleRecentProjectSelect = (entry: RecentProject, options?: { withoutPlugins?: boolean }): void => {
        leaveThen(() => openProjectByKey(entry.key, entry.name, entry.projectId, options?.withoutPlugins));
    };

    const handleStoredProjectSelect = (entry: ReadableStoredProject, options?: { withoutPlugins?: boolean }): void => {
        leaveThen(() => openProjectByKey(entry.key, entry.name, entry.projectId, options?.withoutPlugins));
    };

    const handleTemplateSelect = (templateId: string): void => {
        const template = templates.find((candidate) => candidate.id === templateId);
        if (!template) {
            return;
        }
        leaveThen(() => {
            void runLaunchTemplate({ template, openWithoutPlugins, setLoadingName, setView });
        });
    };

    return { handleNewProject, handleRecentProjectSelect, handleStoredProjectSelect, handleTemplateSelect };
};

type LaunchDropInput = {
    openWithoutPlugins: boolean;
    setView: Dispatch<SetStateAction<LaunchView>>;
    setLoadingName: Dispatch<SetStateAction<string>>;
    setIsDragOver: Dispatch<SetStateAction<boolean>>;
};

const createLaunchDropHandler = ({
    openWithoutPlugins,
    setView,
    setLoadingName,
    setIsDragOver,
}: LaunchDropInput): ((event: DragEvent<HTMLDivElement>) => void) => {
    return (event: DragEvent<HTMLDivElement>): void => {
        event.preventDefault();
        event.stopPropagation();
        setIsDragOver(false);
        let ownerToken: number | undefined;
        // The import says when it starts, so a drop it turns down never leaves this view.
        const showLoading = async (): Promise<void> => {
            ownerToken = setPluginSafeStartPolicy(openWithoutPlugins ? { mode: 'skip-all' } : { mode: 'normal' });
            setLoadingName('Importing files…');
            setView('loading');
            // Long enough for the wait to be painted before the import takes the main thread.
            await new Promise<void>((resolve) => setTimeout(resolve, 100));
        };
        const files = Array.from(event.dataTransfer.files);
        void (async () => {
            let committed = false;
            try {
                const result = await importDroppedLaunchFiles({ files, onReplacementApproved: showLoading });
                // A declined drop never showed the wait, and a superseded one belongs to what replaced it.
                if (result.status === 'kept-open' || result.status === 'superseded') {
                    return;
                }
                if (result.status === 'unsupported') {
                    notifyUser(UNSUPPORTED_DROP_MESSAGE, 'warning');
                    return;
                }
                if (result.status === 'activation-failed') {
                    notifyUser(PROJECT_ACTIVATION_FAILURE_MESSAGE, 'error');
                    setView('home');
                    return;
                }
                committed = true;
                for (const fileName of result.failedFileNames) {
                    notifyUser(`Failed to import "${fileName}"`, 'error');
                }
            } finally {
                if (ownerToken !== undefined) {
                    disarmPluginSafeStartForNextSwitch({ ownerToken, resetToNormal: !committed });
                }
            }
        })();
    };
};

type LaunchDawImportInput = {
    openWithoutPlugins: boolean;
    importingDawProject: boolean;
    setImportingDawProject: Dispatch<SetStateAction<boolean>>;
    setView: Dispatch<SetStateAction<LaunchView>>;
    setLoadingName: Dispatch<SetStateAction<string>>;
    setRecentProjects: Dispatch<SetStateAction<RecentProject[]>>;
};

const createLaunchDawImportHandler = ({
    openWithoutPlugins,
    importingDawProject,
    setImportingDawProject,
    setView,
    setLoadingName,
    setRecentProjects,
}: LaunchDawImportInput): (() => void) => {
    return (): void => {
        if (importingDawProject) {
            return;
        }
        // The picker may stay open without resolving, so the feedback stays scoped to the button.
        setImportingDawProject(true);
        const ownerToken = setPluginSafeStartPolicy(openWithoutPlugins ? { mode: 'skip-all' } : { mode: 'normal' });
        void (async () => {
            let ok = false;
            try {
                ok = await pickAndImportDawProject();
                if (!ok) {
                    return;
                }
                setLoadingName('Imported DAWproject');
                setView('loading');
                setRecentProjects(getRecentProjects().slice(0, RECENT_PROJECTS_LIMIT));
            } finally {
                disarmPluginSafeStartForNextSwitch({ ownerToken, resetToNormal: !ok });
                setImportingDawProject(false);
            }
        })();
    };
};

export type LaunchFlow = {
    view: LaunchView;
    loadingName: string;
    importingDawProject: boolean;
    isDragOver: boolean;
    openWithoutPlugins: boolean;
    recentProjects: RecentProject[];
    storedProjects: readonly StoredProject[];
    storedProjectsLoading: boolean;
    storedProjectsError: string | null;
    openingKey: string | null;
    templates: LaunchTemplate[];
    setView: Dispatch<SetStateAction<LaunchView>>;
    setIsDragOver: Dispatch<SetStateAction<boolean>>;
    setOpenWithoutPlugins: Dispatch<SetStateAction<boolean>>;
    handleNewProject: () => void;
    handleImportDawProject: () => void;
    handleOpenAllProjects: () => void;
    handleRetryStoredProjects: () => void;
    handleRecentProjectSelect: (entry: RecentProject, options?: { withoutPlugins?: boolean }) => void;
    handleStoredProjectSelect: (entry: ReadableStoredProject, options?: { withoutPlugins?: boolean }) => void;
    handleTemplateSelect: (templateId: string) => void;
    handleDrop: (event: DragEvent<HTMLDivElement>) => void;
};

const useStoredProjectsState = () => {
    const [storedProjects, setStoredProjects] = useState<readonly StoredProject[]>([]);
    const [storedProjectsLoading, setStoredProjectsLoading] = useState(true);
    const [storedProjectsError, setStoredProjectsError] = useState<string | null>(null);
    const [storedLoadGeneration, setStoredLoadGeneration] = useState(0);
    const mountedRef = useRef(true);

    const requestRefresh = (): void => {
        setStoredProjectsError(null);
        setStoredProjectsLoading(true);
        setStoredLoadGeneration((generation) => generation + 1);
    };

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    useEffect(() => {
        const controller = new AbortController();
        void (async () => {
            try {
                const nextEntries = await listStoredProjects();
                if (controller.signal.aborted || !mountedRef.current) {
                    return;
                }
                setStoredProjects(nextEntries);
                setStoredProjectsError(null);
                setStoredProjectsLoading(false);
            } catch {
                if (controller.signal.aborted || !mountedRef.current) {
                    return;
                }
                setStoredProjects([]);
                setStoredProjectsError(STORED_PROJECTS_LOAD_ERROR);
                setStoredProjectsLoading(false);
            }
        })();
        return () => {
            controller.abort();
        };
    }, [storedLoadGeneration]);

    return { storedProjects, storedProjectsLoading, storedProjectsError, requestRefresh };
};

const useLaunchLifecycle = (
    view: LaunchView,
    setView: Dispatch<SetStateAction<LaunchView>>,
    onOpenAllProjects: () => void
): void => {
    const viewRef = useRef<LaunchView>(view);
    const onOpenAllProjectsRef = useRef(onOpenAllProjects);

    useEffect(() => {
        viewRef.current = view;
    }, [view]);

    useEffect(() => {
        onOpenAllProjectsRef.current = onOpenAllProjects;
    }, [onOpenAllProjects]);

    useEffect(() => {
        return onDialogOpenAllProjects(() => {
            if (viewRef.current === 'loading') {
                return;
            }
            setView('all-projects');
            onOpenAllProjectsRef.current();
        });
    }, [setView]);
};

export const useLaunchFlow = (): LaunchFlow => {
    const [view, setView] = useState<LaunchView>('home');
    const [loadingName, setLoadingName] = useState('');
    const [openingKey, setOpeningKey] = useState<string | null>(null);
    const [importingDawProject, setImportingDawProject] = useState(false);
    const [isDragOver, setIsDragOver] = useState(false);
    const [openWithoutPlugins, setOpenWithoutPlugins] = useState(false);
    const [recentProjects, setRecentProjects] = useState<RecentProject[]>(() =>
        getRecentProjects().slice(0, RECENT_PROJECTS_LIMIT)
    );
    const stored = useStoredProjectsState();
    useLaunchLifecycle(view, setView, stored.requestRefresh);
    const templates = getTemplates();
    const projectActions = useLaunchProjectActions({
        templates,
        openWithoutPlugins,
        setOpeningKey,
        setView,
        setLoadingName,
        setRecentProjects,
    });
    const handleDrop = createLaunchDropHandler({ openWithoutPlugins, setView, setLoadingName, setIsDragOver });
    const handleImportDawProject = createLaunchDawImportHandler({
        openWithoutPlugins,
        importingDawProject,
        setImportingDawProject,
        setView,
        setLoadingName,
        setRecentProjects,
    });

    const handleOpenAllProjects = (): void => {
        setView('all-projects');
        stored.requestRefresh();
    };

    return {
        view,
        loadingName,
        importingDawProject,
        isDragOver,
        openWithoutPlugins,
        recentProjects,
        storedProjects: stored.storedProjects,
        storedProjectsLoading: stored.storedProjectsLoading,
        storedProjectsError: stored.storedProjectsError,
        openingKey,
        templates,
        setView,
        setIsDragOver,
        setOpenWithoutPlugins,
        handleOpenAllProjects,
        handleRetryStoredProjects: stored.requestRefresh,
        handleDrop,
        handleImportDawProject,
        ...projectActions,
    };
};
