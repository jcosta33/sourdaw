import {
    type ComponentProps,
    type CompositionEvent,
    type FocusEvent,
    type KeyboardEvent,
    type ReactElement,
    useRef,
} from 'react';

import { Search, X } from 'lucide-react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

export type DawSearchInputProps = Omit<ComponentProps<'input'>, 'size' | 'value' | 'onChange'> & {
    value: string;
    onChange: (value: string) => void;
    onClear?: () => void;
    size?: 'micro' | 'sm';
    variant?: 'default' | 'ghost';
    containerClassName?: string;
    inputClassName?: string;
};

const IME_COMPOSITION_KEY_CODE = 229;

const SIZE_CONTAINER_CLASS: Record<NonNullable<DawSearchInputProps['size']>, string> = {
    sm: 'h-7 gap-1.5 px-2',
    micro: 'h-6 gap-1 px-1.5',
};

const SIZE_TEXT_CLASS: Record<NonNullable<DawSearchInputProps['size']>, string> = {
    sm: 'text-compact',
    micro: 'text-dense',
};

const SIZE_ICON_CLASS: Record<NonNullable<DawSearchInputProps['size']>, string> = {
    sm: 'size-3.5',
    micro: 'size-3',
};

const VARIANT_CLASS: Record<NonNullable<DawSearchInputProps['variant']>, string> = {
    // The input has no outline of its own, so a focused box shows its focus as an outline on the container.
    default: `daw-recess ${FORCED_EDGE_CLASS_NAME} forced-colors:focus-within:outline-2 forced-colors:focus-within:-outline-offset-2 forced-colors:focus-within:outline-[CanvasText]`,
    // Ghost sets no outline style of its own, so it names the solid style before the focus outline.
    ghost: 'bg-transparent border-transparent forced-colors:focus-within:outline-solid forced-colors:focus-within:outline-2 forced-colors:focus-within:-outline-offset-2 forced-colors:focus-within:outline-[CanvasText]',
};

// The recessed default has no border, so it gives the pixel back as padding and keeps its size. Ghost has none.
const RECESS_PADDING_CLASS: Record<NonNullable<DawSearchInputProps['size']>, string> = {
    sm: 'px-[9px] py-px',
    micro: 'px-[7px] py-px',
};

function useSearchInputHandlers({
    value,
    onChange,
    onClear,
    onKeyDown,
    onCompositionStart,
    onCompositionEnd,
    onBlur,
}: Pick<
    DawSearchInputProps,
    'value' | 'onChange' | 'onClear' | 'onKeyDown' | 'onCompositionStart' | 'onCompositionEnd' | 'onBlur'
>) {
    const isComposingRef = useRef(false);

    const handleClear = () => {
        onChange('');
        onClear?.();
    };

    const handleCompositionStart = (event: CompositionEvent<HTMLInputElement>) => {
        isComposingRef.current = true;
        onCompositionStart?.(event);
    };

    const handleCompositionEnd = (event: CompositionEvent<HTMLInputElement>) => {
        isComposingRef.current = false;
        onCompositionEnd?.(event);
    };

    const handleBlur = (event: FocusEvent<HTMLInputElement>) => {
        isComposingRef.current = false;
        onBlur?.(event);
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        const isComposing =
            isComposingRef.current ||
            event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === IME_COMPOSITION_KEY_CODE;
        if (event.key === 'Escape' && isComposing) {
            event.stopPropagation();
            return;
        }
        if (event.key === 'Escape' && value) {
            event.stopPropagation();
            event.preventDefault();
            handleClear();
        }
        onKeyDown?.(event);
    };

    return { handleClear, handleCompositionStart, handleCompositionEnd, handleBlur, handleKeyDown };
}

export const DawSearchInput = ({
    value,
    onChange,
    onClear,
    size = 'sm',
    variant = 'default',
    containerClassName,
    inputClassName,
    className,
    type = 'search',
    ref,
    ...props
}: DawSearchInputProps): ReactElement => {
    const inputRef = useRef<HTMLInputElement | null>(null);
    const handlers = useSearchInputHandlers({
        value,
        onChange,
        onClear,
        onKeyDown: props.onKeyDown,
        onCompositionStart: props.onCompositionStart,
        onCompositionEnd: props.onCompositionEnd,
        onBlur: props.onBlur,
    });

    const assignInputRef = (node: HTMLInputElement | null) => {
        inputRef.current = node;
        if (typeof ref === 'function') {
            return ref(node);
        }
        if (ref) {
            ref.current = node;
        }
        return undefined;
    };

    const handleClearClick = () => {
        handlers.handleClear();
        inputRef.current?.focus();
    };

    return (
        <div
            className={cn(
                'relative flex min-w-0 items-center w-full rounded-sm transition-colors focus-within:ring-1 focus-within:ring-ring',
                VARIANT_CLASS[variant],
                SIZE_CONTAINER_CLASS[size],
                variant === 'default' ? RECESS_PADDING_CLASS[size] : '',
                containerClassName,
                className
            )}
        >
            <Search className={cn('shrink-0 text-text-tertiary', SIZE_ICON_CLASS[size])} aria-hidden="true" />
            <input
                ref={assignInputRef}
                type={type}
                value={value}
                onChange={(event) => onChange(event.target.value)}
                className={cn(
                    'min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-text-tertiary [&::-webkit-search-cancel-button]:hidden',
                    SIZE_TEXT_CLASS[size],
                    inputClassName
                )}
                {...props}
                onKeyDown={handlers.handleKeyDown}
                onCompositionStart={handlers.handleCompositionStart}
                onCompositionEnd={handlers.handleCompositionEnd}
                onBlur={handlers.handleBlur}
            />
            {value.length > 0 && (
                <button
                    type="button"
                    onClick={handleClearClick}
                    aria-label="Clear search"
                    className="relative shrink-0 rounded-sm p-0.5 text-text-tertiary after:absolute after:-inset-1 after:content-[''] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                    <X className="size-3" aria-hidden="true" />
                </button>
            )}
        </div>
    );
};
