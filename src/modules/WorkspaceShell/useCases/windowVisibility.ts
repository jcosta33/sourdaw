import { observeDesktopWindowVisibility } from '../repositories/windowVisibility';

/** Start feeding the desktop window's hidden state into the shared display answer. */
export function startWindowVisibilityObservation(): () => void {
    return observeDesktopWindowVisibility();
}
