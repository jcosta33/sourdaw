import { type Dispatch, type DragEvent, type SetStateAction, useEffect, useRef, useState } from 'react';

import { executeUserAppAction } from '#/modules/Command/useCases';
import { getBranchesLostOnReplacement } from '#/modules/CrdtDocument/useCases';
import { pickAndImportDawProject } from '#/modules/DawInterchange/useCases';
import {
    confirmBranchLoss,
    createFromTemplate,
    getRecentProjects,
    getTemplates,
    loadRecentProject,
    newProject,
} from '#/modules/Project/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { importDroppedLaunchFiles } from '../../../useCases/importDroppedLaunchFiles';

import {
    LOADING_QUIPS,
    PROJECT_ACTIVATION_FAILURE_MESSAGE,
    RECENT_PROJECTS_LIMIT,
    UNSUPPORTED_DROP_MESSAGE,
    type GalleryCategory,
    type LaunchView,
    type RecentProject,
} from './LaunchCards';

const QUIP_ROTATION_MS = 2200;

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
    setView: Dispatch<SetStateAction<LaunchView>>;
    setLoadingName: Dispatch<SetStateAction<string>>;
    setRecentProjects: Dispatch<SetStateAction<RecentProject[]>>;
};

type LaunchProjectActions = {
    handleNewProject: () => void;
    handleRecentProjectSelect: (entry: RecentProject) => void;
    handleTemplateSelect: (templateId: string) => void;
};

const refreshRecentProjects = (setRecentProjects: Dispatch<SetStateAction<RecentProject[]>>): void => {
    setRecentProjects(getRecentProjects().slice(0, RECENT_PROJECTS_LIMIT));
};

/**
 * Start a replacement from the launch screen once the user accepts what it
 * deletes. With nothing to delete it starts in the click handler itself, before
 * a shortcut can run; Cancel leaves the home view.
 */
const leaveThen = (setView: Dispatch<SetStateAction<LaunchView>>, replace: () => void): void => {
    if (getBranchesLostOnReplacement().lost.length === 0) {
        replace();
        return;
    }
    void (async () => {
        if ((await confirmBranchLoss()) === 'stay') {
            setView('home');
            return;
        }
        replace();
    })();
};

const createLaunchProjectActions = ({
    templates,
    setView,
    setLoadingName,
    setRecentProjects,
}: LaunchProjectActionsInput): LaunchProjectActions => {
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

    const openRecentProject = (entry: RecentProject): void => {
        setLoadingName(entry.name);
        setView('loading');
        void (async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 80));
            const ok = (await loadRecentProject(entry.key)) === 'committed';
            if (!ok) {
                notifyUser(`Failed to open "${entry.name}"`, 'error');
                refreshRecentProjects(setRecentProjects);
                setView('home');
            }
        })();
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
        leaveThen(setView, startNewProject);
    };

    const handleRecentProjectSelect = (entry: RecentProject): void => {
        leaveThen(setView, () => openRecentProject(entry));
    };

    const handleTemplateSelect = (templateId: string): void => {
        const template = templates.find((candidate) => candidate.id === templateId);
        if (!template) {
            return;
        }
        leaveThen(setView, () => startFromTemplate(template));
    };

    return { handleNewProject, handleRecentProjectSelect, handleTemplateSelect };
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
        const showLoading = (): void => {
            setLoadingName('Importing files…');
            setView('loading');
        };
        // With branches to lose, the loading view waits for the user's answer.
        const asksFirst = getBranchesLostOnReplacement().lost.length > 0;
        if (!asksFirst) {
            showLoading();
        }
        const files = Array.from(event.dataTransfer.files);
        void (async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 100));
            const result = await importDroppedLaunchFiles(
                asksFirst ? { files, onReplacementApproved: showLoading } : { files }
            );
            if (result.status === 'kept-open') {
                setView('home');
                return;
            }
            if (result.status === 'unsupported') {
                notifyUser(UNSUPPORTED_DROP_MESSAGE, 'warning');
                setView('home');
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
    galleryCategory: GalleryCategory;
    loadingName: string;
    importingDawProject: boolean;
    isDragOver: boolean;
    quipIndex: number;
    recentProjects: RecentProject[];
    templates: LaunchTemplate[];
    setView: Dispatch<SetStateAction<LaunchView>>;
    setIsDragOver: Dispatch<SetStateAction<boolean>>;
    handleNewProject: () => void;
    handleImportDawProject: () => void;
    handleExportDawProject: () => void;
    handleOpenGrid: (category: GalleryCategory) => void;
    handleRecentProjectSelect: (entry: RecentProject) => void;
    handleTemplateSelect: (templateId: string) => void;
    handleDrop: (event: DragEvent<HTMLDivElement>) => void;
};

export const useLaunchFlow = (): LaunchFlow => {
    const [view, setView] = useState<LaunchView>('home');
    const [galleryCategory, setGalleryCategory] = useState<GalleryCategory>('all');
    const [loadingName, setLoadingName] = useState('');
    const [importingDawProject, setImportingDawProject] = useState(false);
    const [isDragOver, setIsDragOver] = useState(false);
    const [recentProjects, setRecentProjects] = useState<RecentProject[]>(() =>
        getRecentProjects().slice(0, RECENT_PROJECTS_LIMIT)
    );
    const templates = getTemplates();
    const quipIndex = useQuipRotation(view);
    const projectActions = createLaunchProjectActions({ templates, setView, setLoadingName, setRecentProjects });
    const handleDrop = createLaunchDropHandler({ setView, setLoadingName, setIsDragOver });
    const dawActions = createLaunchDawActions({
        importingDawProject,
        setImportingDawProject,
        setView,
        setLoadingName,
        setRecentProjects,
    });

    const handleOpenGrid = (category: GalleryCategory): void => {
        setGalleryCategory(category);
        setView('grid');
    };

    return {
        view,
        galleryCategory,
        loadingName,
        importingDawProject,
        isDragOver,
        quipIndex,
        recentProjects,
        templates,
        setView,
        setIsDragOver,
        handleOpenGrid,
        handleDrop,
        ...projectActions,
        ...dawActions,
    };
};
