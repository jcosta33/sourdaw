import { type ReactElement, type ReactNode } from 'react';

import { Flame } from 'lucide-react';

import { DawDialogBody } from '#/components/daw/DawDialogBody';
import { DawDialogFooter } from '#/components/daw/DawDialogFooter';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '#/components/ui/dialog';

import { BrowserExportUnavailableNotice } from './BrowserExportUnavailableNotice';
import { ExportDialogFooter, type ExportDialogFooterProps } from './ExportDialogChrome';

const ExportDialogHeader = (): ReactElement => (
    <DialogHeader className="px-6 pb-4 pt-6 border-b border-shadow-edge shadow-[0_1px_0_var(--color-light-edge)]">
        <DialogTitle className="flex items-center gap-2 text-base font-semibold">
            <Flame className="size-4 text-orange-500" />
            Export audio
        </DialogTitle>
        <p className="mt-0.5 text-xs tracking-wide text-muted-foreground">
            The Sourdaw bakery — fresh mixes, ready to share.
        </p>
    </DialogHeader>
);

type ExportDialogLayoutProps = ExportDialogFooterProps & {
    open: boolean;
    children: ReactNode;
};

export const ExportDialogLayout = (props: ExportDialogLayoutProps): ReactElement => (
    <Dialog
        open={props.open}
        onOpenChange={(isOpen) => {
            if (!isOpen && !props.exporting) {
                props.onClose();
            }
        }}
    >
        <DialogContent
            aria-describedby={props.browserExportDescriptionId}
            size="lg"
            frame="flush"
            className="max-h-[calc(100vh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto]"
            showCloseButton={!props.exporting && props.progress !== 100}
        >
            <ExportDialogHeader />
            <DawDialogBody scrollable className="gap-4 px-6 py-5 scroll-pb-5">
                <BrowserExportUnavailableNotice unavailable={props.browserExportUnavailable} />
                {props.children}
            </DawDialogBody>
            <DawDialogFooter align="end" className="px-6">
                <ExportDialogFooter {...props} />
            </DawDialogFooter>
        </DialogContent>
    </Dialog>
);
