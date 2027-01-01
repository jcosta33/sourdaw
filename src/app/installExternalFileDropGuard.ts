export function installExternalFileDropGuard(): () => void {
    function preventFileNavigation(event: DragEvent): void {
        if (event.dataTransfer?.types.includes('Files')) {
            event.preventDefault();
        }
    }

    window.addEventListener('dragover', preventFileNavigation);
    window.addEventListener('drop', preventFileNavigation);

    return () => {
        window.removeEventListener('dragover', preventFileNavigation);
        window.removeEventListener('drop', preventFileNavigation);
    };
}
