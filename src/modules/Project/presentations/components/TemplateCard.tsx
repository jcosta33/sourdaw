import { type ReactElement, type ReactNode } from 'react';

import { cn } from '#/utils/Styles/cn';

import { type TemplateCategory } from '../../models/ProjectTemplateTypes';

import { TEMPLATE_CATEGORY_WORDS } from './templateCategories';
import { getTemplatePicture } from './templatePictures/templatePictures';

export type TemplateCardTemplate = {
    id: string;
    name: string;
    description: string;
    category: TemplateCategory;
};

type TemplateCardProps = {
    template: TemplateCardTemplate;
    preview: ReactNode;
    onSelect: (templateId: string) => void;
    disabled?: boolean;
};

// A native button on purpose: the shared Button primitive sets whitespace-nowrap, which keeps the
// short text from wrapping and pushes it past the card edge.
export const TemplateCard = ({ template, preview, onSelect, disabled = false }: TemplateCardProps): ReactElement => {
    const summary = getTemplatePicture(template.id)?.summary ?? template.description;
    const categoryWord = TEMPLATE_CATEGORY_WORDS[template.category];

    return (
        <button
            type="button"
            aria-label={template.name}
            title={template.description}
            disabled={disabled}
            onClick={() => onSelect(template.id)}
            className={cn(
                'group relative flex w-full min-w-0 cursor-pointer flex-col text-left disabled:cursor-default',
                'before:absolute before:-inset-2 before:rounded-[6px] enabled:hover:before:bg-choice-fill-hover',
                'focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-border-focus'
            )}
        >
            <span className="relative block">{preview}</span>
            <span className="relative mt-[9px] flex items-baseline justify-between gap-2.5">
                <span
                    className={cn(
                        'min-w-0 truncate text-[13px] leading-[18px] text-foreground',
                        'group-disabled:text-label-unavailable'
                    )}
                >
                    {template.name}
                </span>
                {categoryWord ? (
                    <span
                        className={cn(
                            'shrink-0 text-[11px] leading-[15px] text-text-tertiary',
                            'group-disabled:text-label-unavailable'
                        )}
                    >
                        {categoryWord}
                    </span>
                ) : null}
            </span>
            <span
                className={cn(
                    'relative line-clamp-2 text-[11px] leading-[15px] text-pretty text-text-tertiary',
                    'group-disabled:text-label-unavailable'
                )}
            >
                {summary}
            </span>
        </button>
    );
};
