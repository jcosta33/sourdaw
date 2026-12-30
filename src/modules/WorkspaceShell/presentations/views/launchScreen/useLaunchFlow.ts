import { type Dispatch, type DragEvent, type SetStateAction, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

import { useStore } from '#/infra/store/useStore';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { getBranchesLostOnReplacement } from '#/modules/CrdtDocument/useCases';
import { pickAndImportDawProject } from '#/modules/DawInterchange/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import {
    confirmBranchLoss,
    createFromTemplate,
    getRecentProjects,
    getTemplates,
    listStoredProjects,
    loadRecentProject,
    newProject,
} from '#/modules/Project/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { onDialogOpenAllProjects } from '../../../useCases/dialogs/onDialogOpenAllProjects';
import { importDroppedLaunchFiles } from '../../../useCases/importDroppedLaunchFiles';

import {
    getRecentRowId,
    LOADING_QUIPS,
    PROJECT_ACTIVATION_FAILURE_MESSAGE,
    RECENT_PROJECTS_LIMIT,
    UNSUPPORTED_DROP_MESSAGE,
    type LaunchView,
    type ReadableStoredProject,
    type RecentProject,
    type StoredProject,
} from './launchShared';

const QUIP_ROTATION_MS = 2200;
const STORED_PROJECTS_LOAD_ERROR = 'Could not load stored projects. Please try again.';

type LaunchTemplate = ReturnType<typeof getTemplates>[number];

const useQuipRotation = (view: LaunchView): number => {
    const [quipIndex, setQuipIndex] = useState(0);
    const intervalRef = useRef<ReturnType<typeof setInterval>>(undefined);

    useEffect(() => {
        if (view !== 'loading') {
            clearInterval(intervalRef.current);
            return undefined;
        }
        intervalRef.current = setInterval(() => {
            setQuipIndex((i) => (i + 1) % LOADING_QUIPS.length);
        }, QUIP_ROTATION_MS);
        return () => clearInterval(intervalRef.current);
    }, [view]);

    return quipIndex;
};

type LaunchProjectActionsInput = {
    templates: LaunchTemplate[];
    setOpeningKey: Dispatch<SetStateAction<string | null>>;
    setView: Dispatch<SetStateAction<LaunchView>>;
    setLoadingName: Dispatch<SetStateAction<string>>;
    setRecentProjects: Dispatch<SetStateAction<RecentProject[]>>;
};

type LaunchProjectActions = {
    handleNewProject: () => void;
    handleRecentProjectSelect: (entry: RecentProject) => void;
    handleStoredProjectSelect: (entry: ReadableStoredProject) => void;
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
    isMounted: () => boolean;
    setRecentProjects: Dispatch<SetStateAction<RecentProject[]>>;
    setView: Dispatch<SetStateAction<LaunchView>>;
    onSettled: () => void;
};

/** A failed open returns to the row it was chosen from, or to New Project when there is no such row. */
const returnAfterFailedOpen = ({
    key,
    name,
    setRecentProjects,
    setView,
}: Pick<LoadLaunchProjectInput, 'key' | 'name' | 'setRecentProjects' | 'setView'>): void => {
    notifyUser(`Failed to open "${name}"`, 'error');
    // The row has to be back on screen before it can take the focus.
    flushSync(() => {
        refreshRecentProjects(setRecentProjects);
        setView('home');
    });
    const row = document.getElementById(getRecentRowId(key)) ?? document.getElementById('launch-new-project');
    row?.focus();
};

async function runLaunchProjectLoad({
    key,
    name,
    isMounted,
    setRecentProjects,
    setView,
    onSettled,
}: LoadLaunchProjectInput): Promise<void> {
    try {
        await new Promise<void>((resolve) => setTimeout(resolve, 80));
        const outcome = await loadRecentProject(key);
        if (outcome === 'aborted' || !isMounted()) {
            return;
        }
        if (outcome !== 'committed') {
            returnAfterFailedOpen({ key, name, setRecentProjects, setView });
        }
    } catch {
        if (isMounted()) {
            returnAfterFailedOpen({ key, name, setRecentProjects, setView });
        }
    } finally {
        onSettled();
    }
}

const useLaunchProjectActions = ({
    templates,
    setOpeningKey,
    setView,
    setLoadingName,
    setRecentProjects,
}: LaunchProjectActionsInput): LaunchProjectActions => {
    const openingRef = useRef(false);
    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const startNewProject = (): void => {
        setLoadingName('New Project');
        setView('loading');
        void (async () => {
            if (!(await newProject())) {
                notifyUser(PROJECT_ACTIVATION_FAILURE_MESSAGE, 'error');
                setView('home');
            }
        })();
    };

    const openProjectByKey = (key: string, name: string): void => {
        if (openingRef.current) {
            return;
        }
        openingRef.current = true;
        setOpeningKey(key);
        setLoadingName(name);
        setView('loading');
        void runLaunchProjectLoad({
            key,
            name,
            isMounted: () => mountedRef.current,
            setRecentProjects,
            setView,
            onSettled: () => {
                openingRef.current = false;
                if (mountedRef.current) {
                    setOpeningKey(null);
                }
            },
        });
    };

    const startFromTemplate = (template: LaunchTemplate): void => {
        setLoadingName(template.name);
        setView('loading');
        void (async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 80));
            if (!(await createFromTemplate(template.id))) {
                notifyUser(PROJECT_ACTIVATION_FAILURE_MESSAGE, 'error');
                setView('home');
            }
        })();
    };

    const handleNewProject = (): void => {
        leaveThen(startNewProject);
    };

    const handleRecentProjectSelect = (entry: RecentProject): void => {
        leaveThen(() => openProjectByKey(entry.key, entry.name));
    };

    const handleStoredProjectSelect = (entry: ReadableStoredProject): void => {
        leaveThen(() => openProjectByKey(entry.key, entry.name));
    };

    const handleTemplateSelect = (templateId: string): void => {
        const template = templates.find((candidate) => candidate.id === templateId);
        if (!template) {
            return;
        }
        leaveThen(() => startFromTemplate(template));
    };

    return { handleNewProject, handleRecentProjectSelect, handleStoredProjectSelect, handleTemplateSelect };
};

type LaunchDropInput = {
    setView: Dispatch<SetStateAction<LaunchView>>;
    setLoadingName: Dispatch<SetStateAction<string>>;
    setIsDragOver: Dispatch<SetStateAction<boolean>>;
};

const createLaunchDropHandler = ({
    setView,
    setLoadingName,
    setIsDragOver,
}: LaunchDropInput): ((event: DragEvent<HTMLDivElement>) => void) => {
    return (event: DragEvent<HTMLDivElement>): void => {
        event.preventDefault();
        event.stopPropagation();
        setIsDragOver(false);
        // The import says when it starts, so a drop it turns down never leaves this view.
        const showLoading = async (): Promise<void> => {
            setLoadingName('Importing files…');
            setView('loading');
            // Long enough for the wait to be painted before the import takes the main thread.
            await new Promise<void>((resolve) => setTimeout(resolve, 100));
        };
        const files = Array.from(event.dataTransfer.files);
        void (async () => {
            const result = await importDroppedLaunchFiles({ files, onReplacementApproved: showLoading });
            if (result.status === 'kept-open') {
                // Only the wait is left: a question answered before it leaves the view as it was.
                setView((current) => (current === 'loading' ? 'home' : current));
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
            if (result.status === 'superseded') {
                return;
            }
            for (const fileName of result.failedFileNames) {
                notifyUser(`Failed to import "${fileName}"`, 'error');
            }
        })();
    };
};

type LaunchDawActionsInput = {
    importingDawProject: boolean;
    setImportingDawProject: Dispatch<SetStateAction<boolean>>;
    setView: Dispatch<SetStateAction<LaunchView>>;
    setLoadingName: Dispatch<SetStateAction<string>>;
    setRecentProjects: Dispatch<SetStateAction<RecentProject[]>>;
};

type LaunchDawActions = {
    handleImportDawProject: () => void;
    handleExportDawProject: () => void;
};

const createLaunchDawActions = ({
    importingDawProject,
    setImportingDawProject,
    setView,
    setLoadingName,
    setRecentProjects,
}: LaunchDawActionsInput): LaunchDawActions => {
    const handleImportDawProject = (): void => {
        if (importingDawProject) {
            return;
        }
        // The picker may stay open without resolving, so the feedback stays scoped to the button.
        setImportingDawProject(true);
        void (async () => {
            try {
                const ok = await pickAndImportDawProject();
                if (!ok) {
                    return;
                }
                setLoadingName('Imported DAWproject');
                setView('loading');
                setRecentProjects(getRecentProjects().slice(0, RECENT_PROJECTS_LIMIT));
            } finally {
                setImportingDawProject(false);
            }
        })();
    };

    const handleExportDawProject = (): void => {
        void executeUserAppAction({ type: 'exportDawProject' });
    };

    return { handleImportDawProject, handleExportDawProject };
};

export type LaunchFlow = {
    view: LaunchView;
    loadingName: string;
    importingDawProject: boolean;
    /** A project is open and settled, so there is something to export. */
    canExportDawProject: boolean;
    isDragOver: boolean;
    quipIndex: number;
    recentProjects: RecentProject[];
    storedProjects: readonly StoredProject[];
    storedProjectsLoading: boolean;
    storedProjectsError: string | null;
    openingKey: string | null;
    templates: LaunchTemplate[];
    setView: Dispatch<SetStateAction<LaunchView>>;
    setIsDragOver: Dispatch<SetStateAction<boolean>>;
    handleNewProject: () => void;
    handleImportDawProject: () => void;
    handleExportDawProject: () => void;
    handleOpenAllProjects: () => void;
    handleRetryStoredProjects: () => void;
    handleRecentProjectSelect: (entry: RecentProject) => void;
    handleStoredProjectSelect: (entry: ReadableStoredProject) => void;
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
    const [recentProjects, setRecentProjects] = useState<RecentProject[]>(() =>
        getRecentProjects().slice(0, RECENT_PROJECTS_LIMIT)
    );
    const stored = useStoredProjectsState();
    useLaunchLifecycle(view, setView, stored.requestRefresh);
    const templates = getTemplates();
    const project = useStore(projectStore, defaultProjectStoreState);
    const quipIndex = useQuipRotation(view);
    const projectActions = useLaunchProjectActions({
        templates,
        setOpeningKey,
        setView,
        setLoadingName,
        setRecentProjects,
    });
    const handleDrop = createLaunchDropHandler({ setView, setLoadingName, setIsDragOver });
    const dawActions = createLaunchDawActions({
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
        canExportDawProject: project.initialized && !project.loading,
        isDragOver,
        quipIndex,
        recentProjects,
        storedProjects: stored.storedProjects,
        storedProjectsLoading: stored.storedProjectsLoading,
        storedProjectsError: stored.storedProjectsError,
        openingKey,
        templates,
        setView,
        setIsDragOver,
        handleOpenAllProjects,
        handleRetryStoredProjects: stored.requestRefresh,
        handleDrop,
        ...projectActions,
        ...dawActions,
    };
};
