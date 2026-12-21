import { type ReactElement, type ReactNode } from 'react';

import { Flame } from 'lucide-react';

import { DawDialogBody } from '#/components/daw/DawDialogBody';
import { DawDialogFooter } from '#/components/daw/DawDialogFooter';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '#/components/ui/dialog';

import { BrowserExportUnavailableNotice, ExportDialogFooter, type ExportDialogFooterProps } from './ExportDialogChrome';

const ExportDialogHeader = (): ReactElement => (
    <DialogHeader
        className="relative overflow-hidden px-6 pb-4 pt-6 rounded-t-xl"
        style={{
            background: 'linear-gradient(180deg, rgba(120,53,15,0.4) 0%, rgba(10,10,10,1) 100%)',
            boxShadow: 'inset 0 1px 0 rgba(251,146,60,0.1), inset 0 -1px rgba(251,146,60,0.05)',
            margin: '-1.5rem -1.5rem 0 -1.5rem',
        }}
    >
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_top,_var(--tw-gradient-stops))] from-amber-500/10 via-transparent to-transparent" />
        <DialogTitle className="relative flex items-center gap-2 text-base font-semibold text-orange-50/90">
            <Flame className="size-4 text-orange-500" />
            Export audio
        </DialogTitle>
        <p className="mt-0.5 text-xs tracking-wide text-orange-500/70">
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
            className="max-h-[calc(100vh-2rem)] w-[min(620px,calc(100vw-2rem))] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-xl border border-orange-900/40 bg-surface-base p-0 shadow-[0_0_40px_rgba(234,88,12,0.1)] sm:max-w-[620px]"
            showCloseButton={!props.exporting && props.progress !== 100}
        >
            <ExportDialogHeader />
            <DawDialogBody scrollable className="gap-4 bg-transparent px-6 py-5 scroll-pb-5">
                <BrowserExportUnavailableNotice unavailable={props.browserExportUnavailable} />
                {props.children}
            </DawDialogBody>
            <DawDialogFooter tone="warm" align="end" className="px-6">
                <ExportDialogFooter {...props} />
            </DawDialogFooter>
        </DialogContent>
    </Dialog>
);
