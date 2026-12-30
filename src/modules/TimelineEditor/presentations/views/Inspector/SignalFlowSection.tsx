import { type ReactElement } from 'react';

import { ChevronRight, ChevronDown } from 'lucide-react';

import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { Button } from '#/components/ui/button';
import { RoutingGraph } from '#/modules/Routing/presentations/views';
import { cn } from '#/utils/Styles/cn';

import {
    CLOSED_CHEVRON_CLASS_NAME,
    OPEN_CHEVRON_CLASS_NAME,
} from '../../components/Inspector/disclosureChevronClassNames';
import { SurfaceCard } from '../../components/Inspector/SurfaceCard';

type SignalFlowSectionProps = {
    expanded: boolean;
    onExpandedChange: (expanded: boolean) => void;
};

export const SignalFlowSection = ({ expanded, onExpandedChange }: SignalFlowSectionProps): ReactElement => {
    return (
        <div>
            <DawHeaderBand compact placement="inPanel">
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    className="-ml-1 flex w-full items-center justify-start gap-1 pl-1"
                    onClick={() => {
                        onExpandedChange(!expanded);
                    }}
                    aria-expanded={expanded}
                >
                    {expanded ? (
                        <ChevronDown className={cn('size-3 text-muted-foreground', OPEN_CHEVRON_CLASS_NAME)} />
                    ) : (
                        <ChevronRight className={cn('size-3 text-muted-foreground', CLOSED_CHEVRON_CLASS_NAME)} />
                    )}
                    <span
                        className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider"
                        style={{ textShadow: '0 1px 2px rgba(0,0,0,0.6)' }}
                    >
                        Signal Flow
                    </span>
                </Button>
            </DawHeaderBand>
            {expanded ? (
                <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
                    <SurfaceCard>
                        <div className="rounded bg-surface-overlay p-1">
                            <RoutingGraph />
                        </div>
                    </SurfaceCard>
                </div>
            ) : null}
        </div>
    );
};
