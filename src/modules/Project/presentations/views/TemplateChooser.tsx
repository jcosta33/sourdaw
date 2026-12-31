import { type ReactElement, useState } from 'react';

import { DawLoadingPanel } from '#/components/daw/DawLoadingPanel';
import { SourdawMark } from '#/components/daw/SourdawMark';
import { Row } from '#/components/layout';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '#/components/ui/dialog';

import { type TemplateCategory } from '../../models/ProjectTemplateTypes';
import { pendingProjectReplacements } from '../../useCases/projectPersistence/pendingProjectReplacements';
import { saveProjectBeforeReplacement } from '../../useCases/projectPersistence/saveProject/saveProjectBeforeReplacement';
import { createFromTemplate } from '../../useCases/projectTemplates/templateDefinitions/createFromTemplate';
import { getTemplates } from '../../useCases/projectTemplates/templateDefinitions/getTemplates';

import { TemplateGallery } from './TemplateGallery';

type TemplateChooserProps = {
    open: boolean;
    onClose: () => void;
    initialCategory?: TemplateCategory | 'all';
};

type ChooserBodyProps = {
    isLoading: boolean;
    loadingName: string;
    templates: ReturnType<typeof getTemplates>;
    initialCategory: TemplateCategory | 'all';
    onSelect: (templateId: string) => void;
};

/** The dialog's content: the gallery to choose from, or the wait while the choice is built. */
const ChooserBody = ({
    isLoading,
    loadingName,
    templates,
    initialCategory,
    onSelect,
}: ChooserBodyProps): ReactElement => {
    if (isLoading) {
        return (
            <>
                <DialogTitle className="sr-only">Preparing {loadingName}</DialogTitle>
                <div role="status" className="flex flex-col items-center py-14 text-center">
                    <DawLoadingPanel projectName={loadingName} preparing />
                </div>
            </>
        );
    }

    const header = (
        <DialogHeader className="min-w-0 pb-0">
            <Row gap={3}>
                <SourdawMark className="size-7" />
                <DialogTitle>Start a new project</DialogTitle>
            </Row>
        </DialogHeader>
    );

    // The right padding keeps the tabs clear of the dialog's close button.
    return (
        <TemplateGallery
            templates={templates}
            initialCategory={initialCategory}
            onSelect={onSelect}
            disabled={isLoading}
            heading={header}
            className="flex-1 pr-4"
        />
    );
};

export const TemplateChooser = ({ open, onClose, initialCategory = 'all' }: TemplateChooserProps): ReactElement => {
    const [isLoading, setIsLoading] = useState(false);
    const [openSession, setOpenSession] = useState(0);
    const [loadingName, setLoadingName] = useState('');
    const templates = getTemplates();

    const [prevOpen, setPrevOpen] = useState(open);
    if (prevOpen !== open) {
        setPrevOpen(open);
        if (open) {
            setOpenSession((session) => session + 1);
            setIsLoading(false);
        }
    }

    const handleSelect = (templateId: string) => {
        const template = templates.find((time) => time.id === templateId);
        setLoadingName(template?.name ?? 'Project');
        setIsLoading(true);
        const isStillChosen = pendingProjectReplacements.capture();

        void (async () => {
            try {
                // Save before replacing: a failed save, or one that leaves
                // the project dirty, asks whether to leave without saving;
                // Cancel keeps the current project open. Choosing the open
                // project meanwhile withdraws the template.
                const outgoingProject = await saveProjectBeforeReplacement();
                if (outgoingProject === 'stay' || !isStillChosen()) {
                    return;
                }
                await createFromTemplate(templateId, { outgoingProject, shouldProceed: isStillChosen });
            } finally {
                setIsLoading(false);
                onClose();
            }
        })();
    };

    return (
        <Dialog
            open={open}
            onOpenChange={(isOpen) => {
                if (!isOpen && !isLoading) {
                    onClose();
                }
            }}
        >
            <DialogContent
                className={
                    isLoading
                        ? 'sm:max-w-[640px] overflow-hidden'
                        : 'flex h-[calc(100dvh-4rem)] max-h-[760px] flex-col overflow-hidden sm:max-w-[min(1040px,calc(100%-2rem))]'
                }
                showCloseButton={!isLoading}
            >
                <ChooserBody
                    key={openSession}
                    isLoading={isLoading}
                    loadingName={loadingName}
                    templates={templates}
                    initialCategory={initialCategory}
                    onSelect={handleSelect}
                />
            </DialogContent>
        </Dialog>
    );
};
