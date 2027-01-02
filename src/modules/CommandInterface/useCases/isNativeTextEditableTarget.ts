import { isHtmlElement, isHtmlInputElement, isHtmlTextAreaElement } from '#/utils/UI/domRealm';

/** Native responder editing applies only to DOM text-editing surfaces. */
export function isNativeTextEditableTarget(target: Element | null): boolean {
    return (
        isHtmlInputElement(target) ||
        isHtmlTextAreaElement(target) ||
        (isHtmlElement(target) &&
            (target.isContentEditable === true || target.getAttribute('contenteditable') === 'true'))
    );
}
