import { type ReactElement, type ReactNode } from 'react';

import { X } from 'lucide-react';

import { DawDialogBody } from '#/components/daw/DawDialogBody';
import { DawDialogFooter } from '#/components/daw/DawDialogFooter';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle } from '#/components/ui/dialog';

import { BrowserExportUnavailableNotice } from './BrowserExportUnavailableNotice';
import { ExportDialogFooter, type ExportDialogFooterProps } from './ExportDialogChrome';

const ExportDialogHeader = (): ReactElement => (
    <DialogHeader className="min-h-[58px] flex-row items-baseline gap-3 px-6 pt-[17px] pb-[15px] text-left max-[559px]:flex-col max-[559px]:items-start max-[559px]:gap-1">
        <DialogTitle className="text-xl leading-[26px] font-light whitespace-nowrap">Export audio</DialogTitle>
        {/* The right padding keeps the line clear of the close key. */}
        <p className="pr-8 text-caption leading-[15px] text-text-tertiary">
            The Sourdaw bakery — fresh mixes, ready to share.
        </p>
    </DialogHeader>
);

type ExportDialogLayoutProps = ExportDialogFooterProps & {
    open: boolean;
    /** What stands beside the keys in the foot. */
    readout: ReactNode;
    /** What is said above the foot, outside the scrolling body so that it is never out of view. */
    messages: ReactNode;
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
            frame="flush"
            className="max-h-[calc(100dvh-2rem)] w-[860px] grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-[calc(100vw-2rem)]"
            showCloseButton={false}
        >
            <ExportDialogHeader />
            <DawDialogBody scrollable className="@container gap-4 px-6 pt-0 pb-5 scroll-pb-5">
                {props.children}
            </DawDialogBody>
            {/* The messages belong to the foot, so that a notice does not cover them. */}
            <div data-slot="dialog-footer">
                <BrowserExportUnavailableNotice unavailable={props.browserExportUnavailable} />
                {props.messages}
                <DawDialogFooter align="end" className="flex-wrap gap-3 px-6 py-4" data-testid="export-foot">
                    {props.readout}
                    {/* One box, so that the keys wrap under the readout together. */}
                    <Row gap={3} shrink={false} className="ml-auto">
                        <ExportDialogFooter {...props} />
                    </Row>
                </DawDialogFooter>
            </div>
            {!props.exporting && props.progress !== 100 ? (
                <DialogClose asChild>
                    <Button variant="ghost" size="icon-sm" aria-label="Close" className="absolute top-[17px] right-4">
                        <X className="size-4" aria-hidden="true" />
                    </Button>
                </DialogClose>
            ) : null}
        </DialogContent>
    </Dialog>
);
