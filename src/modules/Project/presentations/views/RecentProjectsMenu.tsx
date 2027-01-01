import { type PointerEvent, type ReactElement, type Ref, useRef, useState } from 'react';

import { ChevronDown } from 'lucide-react';

import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuShortcut,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { openBrowserProjectTab, openExportDialog, toggleBranchManager } from '#/modules/WorkspaceShell/useCases';
import { isDesktopRuntime } from '#/utils/desktopRuntime';

import { type TemplateCategory } from '../../models/ProjectTemplateTypes';
import { exportProjectFile } from '../../useCases/projectPersistence/fileIO/exportProjectFile';
import { pickAndImportProjectFile } from '../../useCases/projectPersistence/fileIO/pickAndImportProjectFile';
import { newProject } from '../../useCases/projectPersistence/newProject';
import { openProjectDirectoryFromPicker } from '../../useCases/projectPersistence/openProjectDirectoryFromPicker';
import { pendingProjectReplacements } from '../../useCases/projectPersistence/pendingProjectReplacements';
import { saveProject } from '../../useCases/projectPersistence/saveProject/saveProject';
import { saveProjectBeforeReplacement } from '../../useCases/projectPersistence/saveProject/saveProjectBeforeReplacement';

import { ArrangementSelector } from './ArrangementSelector';
import { ProjectBackupsDialog } from './ProjectBackupsDialog';
import { RecentProjectsSubmenu } from './RecentProjectsSubmenu';
import { TemplateChooser } from './TemplateChooser';

const CLEARS_PROJECT_BAR_OFFSET = 8;

const startNewProject = (): void => {
    const isStillChosen = pendingProjectReplacements.capture();
    void (async () => {
        // A failed save, or one that resolved with the project still dirty
        // (a plugin capture rejected before commit keeps that edit
        // uncaptured), asks whether to leave without saving; Cancel keeps
        // the project open. Choosing the open project meanwhile withdraws
        // the new project.
        const outgoingProject = await saveProjectBeforeReplacement();
        if (outgoingProject === 'stay' || !isStillChosen()) {
            return;
        }
        void newProject(undefined, { outgoingProject, shouldProceed: isStillChosen });
    })();
};

/** Keeps the pointer from moving the menu's focus, which would end a rename in progress. */
const keepFocus = (event: PointerEvent): void => {
    event.preventDefault();
};

/**
 * A press outside the menu removes the name field with it, at once where no close animation holds it, and a
 * removed field reports no blur. Blurring it first saves the typed name as leaving the field does.
 */
const leaveNameField = (): void => {
    if (document.activeElement instanceof HTMLInputElement) {
        document.activeElement.blur();
    }
};

type ProjectMenuShortcuts = {
    save: string | undefined;
    exportAudio: string | undefined;
};

type ProjectEntriesProps = {
    shortcuts: ProjectMenuShortcuts;
    onChooseTemplate: (category: TemplateCategory | 'all') => void;
    onChooseRename: () => void;
    onChooseBackups: () => void;
};

const ProjectEntries = ({
    shortcuts,
    onChooseTemplate,
    onChooseRename,
    onChooseBackups,
}: ProjectEntriesProps): ReactElement => (
    <>
        <DropdownMenuItem data-testid="menu-new-project" onSelect={startNewProject}>
            New Project
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onChooseTemplate('all')}>New from Template…</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onChooseTemplate('demo')}>Load Demo Project…</DropdownMenuItem>
        <RecentProjectsSubmenu />

        <DropdownMenuSeparator />

        <DropdownMenuItem
            onSelect={() => {
                void saveProject({ requestFolderSelection: true });
            }}
        >
            Save
            <DropdownMenuShortcut>{shortcuts.save}</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onChooseRename}>Rename…</DropdownMenuItem>
        <DropdownMenuItem onSelect={openBrowserProjectTab}>Project Settings…</DropdownMenuItem>
        <DropdownMenuItem onSelect={toggleBranchManager}>Branch Manager…</DropdownMenuItem>
        <DropdownMenuItem data-testid="menu-project-backups" onSelect={onChooseBackups}>
            Automatic Backups…
        </DropdownMenuItem>

        <DropdownMenuSeparator />

        <DropdownMenuItem onSelect={() => openExportDialog()}>
            Export Audio…
            <DropdownMenuShortcut>{shortcuts.exportAudio}</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem
            onSelect={() => {
                void exportProjectFile();
            }}
        >
            Export Project File…
        </DropdownMenuItem>
        <DropdownMenuItem
            onSelect={() => {
                void pickAndImportProjectFile();
            }}
        >
            Import Project File…
        </DropdownMenuItem>
        {!isDesktopRuntime() && typeof window.showDirectoryPicker === 'function' ? (
            <DropdownMenuItem
                onSelect={() => {
                    void openProjectDirectoryFromPicker();
                }}
            >
                Open Project Folder…
            </DropdownMenuItem>
        ) : null}

        <DropdownMenuSeparator />
    </>
);

type RecentProjectsMenuProps = {
    name: string;
    shortcuts: ProjectMenuShortcuts;
    onRename: () => void;
    triggerRef?: Ref<HTMLButtonElement>;
    describedBy?: string;
};

type ProjectMenuDialogsProps = {
    templateChooserOpen: boolean;
    templateChooserCategory: TemplateCategory | 'all';
    backupsOpen: boolean;
    onCloseTemplateChooser: () => void;
    onCloseBackups: () => void;
};

const ProjectMenuDialogs = ({
    templateChooserOpen,
    templateChooserCategory,
    backupsOpen,
    onCloseTemplateChooser,
    onCloseBackups,
}: ProjectMenuDialogsProps): ReactElement => (
    <>
        <TemplateChooser
            open={templateChooserOpen}
            initialCategory={templateChooserCategory}
            onClose={onCloseTemplateChooser}
        />
        <ProjectBackupsDialog open={backupsOpen} onClose={onCloseBackups} />
    </>
);

/** The Project menu, on the key that holds the open project's name. */
export const RecentProjectsMenu = ({
    name,
    shortcuts,
    onRename,
    triggerRef,
    describedBy,
}: RecentProjectsMenuProps): ReactElement => {
    const [templateChooserOpen, setTemplateChooserOpen] = useState(false);
    const [templateChooserCategory, setTemplateChooserCategory] = useState<TemplateCategory | 'all'>('all');
    const [backupsOpen, setBackupsOpen] = useState(false);
    const [renamingArrangement, setRenamingArrangement] = useState(false);
    const renameChosenRef = useRef(false);

    const chooseTemplate = (category: TemplateCategory | 'all') => {
        setTemplateChooserCategory(category);
        setTemplateChooserOpen(true);
    };

    return (
        <>
            <DropdownMenu onOpenChange={() => setRenamingArrangement(false)}>
                <DropdownMenuTrigger asChild>
                    <Button
                        ref={triggerRef}
                        variant="bare"
                        size="bare"
                        type="button"
                        data-testid="project-name"
                        aria-label={`Project menu: ${name}`}
                        aria-describedby={describedBy}
                        className="h-[30px] min-w-0 shrink gap-1.5 rounded-sm px-1.5 text-sm font-normal text-text-primary hover:bg-accent aria-expanded:bg-accent"
                    >
                        <span className="transport-bar__project-title min-w-8 truncate" title={name}>
                            {name}
                        </span>
                        <ChevronDown data-testid="project-menu-chevron" className="size-4" aria-hidden="true" />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                    align="start"
                    sideOffset={CLEARS_PROJECT_BAR_OFFSET}
                    loop
                    aria-label="Project menu"
                    // Radix names the menu after its trigger, whose name carries the project's.
                    aria-labelledby={undefined}
                    className="w-[236px] max-h-[calc(100vh-3rem)] overflow-y-auto overscroll-contain"
                    onPointerMoveCapture={renamingArrangement ? keepFocus : undefined}
                    onPointerOutCapture={renamingArrangement ? keepFocus : undefined}
                    onPointerDownOutside={renamingArrangement ? leaveNameField : undefined}
                    onCloseAutoFocus={(event) => {
                        if (!renameChosenRef.current) {
                            return;
                        }
                        // The field takes this key's place, so focus must not go back to the key.
                        event.preventDefault();
                        renameChosenRef.current = false;
                        onRename();
                    }}
                >
                    <ProjectEntries
                        shortcuts={shortcuts}
                        onChooseTemplate={chooseTemplate}
                        onChooseRename={() => {
                            renameChosenRef.current = true;
                        }}
                        onChooseBackups={() => setBackupsOpen(true)}
                    />
                    <ArrangementSelector onRenamingChange={setRenamingArrangement} />
                </DropdownMenuContent>
            </DropdownMenu>
            <ProjectMenuDialogs
                templateChooserOpen={templateChooserOpen}
                templateChooserCategory={templateChooserCategory}
                backupsOpen={backupsOpen}
                onCloseTemplateChooser={() => setTemplateChooserOpen(false)}
                onCloseBackups={() => setBackupsOpen(false)}
            />
        </>
    );
};
