import { type ReactElement } from 'react';

import { Ellipsis, X } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { showBottomDockAgent } from '#/modules/WorkspaceShell/useCases';

import { toggleMixAnalysisPanel } from '../../../stores/mixAnalysisStore';
import { toggleChat } from '../../../useCases/aiPanelActions/toggleChat';
import { clearChatThread } from '../../../useCases/clearChatThread';
import { toggleAiHistoryPanel } from '../../../useCases/toggleAiHistoryPanel';

function ChatPanelMoreMenu({ isGenerating }: { isGenerating: boolean }): ReactElement {
    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button
                    variant="ghost"
                    size="icon-sm"
                    title="More"
                    aria-label="More chat actions"
                    className="text-text-tertiary aria-expanded:bg-accent aria-expanded:text-text-primary"
                >
                    <Ellipsis className="size-3.5" />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-[178px]">
                <DropdownMenuItem onSelect={toggleAiHistoryPanel}>Action history</DropdownMenuItem>
                <DropdownMenuItem onSelect={toggleMixAnalysisPanel}>Mix analysis</DropdownMenuItem>
                <DropdownMenuItem onSelect={showBottomDockAgent}>Open the Agent tab</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled={isGenerating} onSelect={clearChatThread}>
                    Clear chat history
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

export function ChatPanelHeader({ isGenerating }: { isGenerating: boolean }): ReactElement {
    return (
        <>
            <Row gap={0.5} shrink={false} className="h-12 pr-[9px] pl-3">
                <h2 className="min-w-0 flex-1 truncate text-base leading-5 text-text-primary">Agent</h2>
                <ChatPanelMoreMenu isGenerating={isGenerating} />
                <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={toggleChat}
                    title="Close Chat Panel"
                    aria-label="Close chat panel"
                    className="text-text-tertiary"
                >
                    <X className="size-3.5" />
                </Button>
            </Row>
            <div
                aria-hidden="true"
                className="h-px shrink-0 bg-shadow-edge shadow-[0_1px_0_var(--color-light-edge)] forced-colors:bg-[CanvasText]"
            />
        </>
    );
}
