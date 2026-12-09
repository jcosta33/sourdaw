const FERMENTER_ADMISSION =
    "${{ !cancelled() && github.event_name == 'schedule' && github.ref == 'refs/heads/main' && steps.build-packaged-app.outcome == 'success' }}";
const FERMENTER_UPLOAD_ADMISSION =
    "${{ !cancelled() && (steps.prove-fermenter.outcome == 'success' || steps.prove-fermenter.outcome == 'failure') }}";

export const DESKTOP_MEASURE_STEPS = [
    'Checkout',
    'Enable Corepack',
    'Set up pnpm',
    'Set up Node',
    'Install the pinned Rust toolchain',
    'Cache cargo build',
    'Install dependencies',
    'Install a virtual audio output device',
    'Select the virtual device as the output',
    'Install the harness plugin',
    'Build the packaged desktop app',
    'Capture the Fermenter build receipt',
    'Measure the packaged app',
    'Prove the agent workspace in the packaged app',
    'Upload the measurement record',
    'Upload the agent workspace proof record',
    'Prove Fermenter in the packaged app',
    'Upload the Fermenter proof record',
    'Prove premium editor mounts in the packaged app',
    'Upload the premium editor proof record',
    'Prove premium editor workspace in the packaged app',
    'Upload the premium editor workspace proof record',
    'Observe Grand Boule output audition in the packaged app',
    'Upload the Grand Boule output audition record',
    'Compare the Grand Boule BlackHole capture buffer',
    'Upload the Grand Boule buffer comparison record',
    'Observe Crumbs Sampler in the packaged app',
    'Upload the Crumbs Sampler record',
    'Diagnose the Grand Boule reference across Core Audio',
    'Upload the Grand Boule reference witness record',
] as const;

export const DESKTOP_MEASURE_CONDITIONAL_STEPS: ReadonlyArray<readonly [string, string]> = [
    ['Prove premium editor workspace in the packaged app', FERMENTER_ADMISSION],
    [
        'Upload the premium editor workspace proof record',
        "${{ !cancelled() && (steps.prove-editor-workspace.outcome == 'success' || steps.prove-editor-workspace.outcome == 'failure') }}",
    ],
    ['Observe Grand Boule output audition in the packaged app', FERMENTER_ADMISSION],
    [
        'Upload the Grand Boule output audition record',
        "${{ !cancelled() && (steps.prove-grand-boule-audition.outcome == 'success' || steps.prove-grand-boule-audition.outcome == 'failure') }}",
    ],
    [
        'Compare the Grand Boule BlackHole capture buffer',
        "${{ !cancelled() && github.event_name == 'schedule' && github.ref == 'refs/heads/main' && github.run_attempt == '1' && steps.build-packaged-app.outcome == 'success' && (steps.prove-grand-boule-audition.outcome == 'success' || steps.prove-grand-boule-audition.outcome == 'failure') }}",
    ],
    [
        'Upload the Grand Boule buffer comparison record',
        "${{ !cancelled() && steps.compare-grand-boule-buffer.outcome == 'success' }}",
    ],
    ['Observe Crumbs Sampler in the packaged app', FERMENTER_ADMISSION],
    [
        'Upload the Crumbs Sampler record',
        "${{ !cancelled() && (steps.prove-crumbs-sampler.outcome == 'success' || steps.prove-crumbs-sampler.outcome == 'failure') }}",
    ],
    [
        'Diagnose the Grand Boule reference across Core Audio',
        "${{ !cancelled() && github.event_name == 'schedule' && github.ref == 'refs/heads/main' && github.run_attempt == '1' && steps.build-packaged-app.outcome == 'success' && steps.prove-grand-boule-audition.outcome == 'failure' }}",
    ],
    [
        'Upload the Grand Boule reference witness record',
        "${{ !cancelled() && steps.diagnose-grand-boule-reference.outcome == 'success' }}",
    ],
    ['Capture the Fermenter build receipt', FERMENTER_ADMISSION],
    ['Prove Fermenter in the packaged app', FERMENTER_ADMISSION],
    ['Upload the Fermenter proof record', FERMENTER_UPLOAD_ADMISSION],
    ['Prove premium editor mounts in the packaged app', FERMENTER_ADMISSION],
    [
        'Upload the premium editor proof record',
        "${{ !cancelled() && (steps.prove-premium-editors.outcome == 'success' || steps.prove-premium-editors.outcome == 'failure') }}",
    ],
    ['Upload the measurement record', 'always()'],
    ['Prove the agent workspace in the packaged app', "always() && steps.build-packaged-app.outcome == 'success'"],
    ['Upload the agent workspace proof record', 'always()'],
];
