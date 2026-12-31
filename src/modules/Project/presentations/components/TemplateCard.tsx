import { type ReactElement, type ReactNode, useId } from 'react';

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
    const descriptionId = useId();

    return (
        <button
            type="button"
            aria-label={template.name}
            aria-describedby={categoryWord ? descriptionId : undefined}
            title={template.description}
            disabled={disabled}
            onClick={() => onSelect(template.id)}
            className={cn(
                'group @container relative flex w-full min-w-0 cursor-pointer flex-col text-left disabled:cursor-default',
                'before:absolute before:-inset-2 before:rounded-[6px] enabled:hover:before:bg-choice-fill-hover',
                'focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-border-focus'
            )}
        >
            {/* A narrow card has no room for its text in two lines. The third one comes out of its picture, so that
                every card keeps its height. */}
            <span className="relative block @max-[180px]:[--summary-third-line:15px]">{preview}</span>
            <span
                className={cn(
                    'relative mt-[9px] truncate text-[13px] leading-[18px] text-name-idle',
                    'group-enabled:group-hover:text-foreground group-focus-visible:text-foreground',
                    'group-disabled:text-label-unavailable'
                )}
            >
                {template.name}
            </span>
            {/* Heard and not seen: on screen the tabs already sort the cards by category. */}
            {categoryWord ? (
                <span id={descriptionId} className="sr-only">
                    {`${categoryWord}. ${template.description}`}
                </span>
            ) : null}
            <span
                className={cn(
                    // The measure of the narrowest card that has room to spare: a wider one still breaks the text
                    // over two lines, so that the last row of a gallery ends where it is sized to end.
                    'relative line-clamp-2 h-[30px] max-w-[260px] text-[11px] leading-[15px] text-pretty text-text-tertiary',
                    '@max-[180px]:line-clamp-3 @max-[180px]:h-[45px]',
                    'group-disabled:text-label-unavailable'
                )}
            >
                {summary}
            </span>
        </button>
    );
};
