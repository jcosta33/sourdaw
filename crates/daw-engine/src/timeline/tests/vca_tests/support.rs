use super::*;

pub(super) struct NoDevices;

impl DeviceChain for NoDevices {
    fn run_device(
        &mut self,
        _effect_id: usize,
        _left: &mut [f32],
        _right: &mut [f32],
        _frames: usize,
        _detector: Option<DetectorInput<'_>>,
    ) {
    }

    fn run_generator(
        &mut self,
        _effect_id: usize,
        _mix: GeneratorMix<'_>,
        _frames: usize,
        _auxiliary: ClapAuxOutputs<'_>,
    ) {
    }
}

pub(super) struct FixedLatencyDevices {
    pub(super) latency: usize,
}

impl CompensationDevices for FixedLatencyDevices {
    fn device_latency(&self, _effect_id: usize) -> usize {
        self.latency
    }

    fn aim_generator(&mut self, _effect_id: usize, _depth: usize) -> bool {
        false
    }
}

pub(super) fn constant_clip(clip_id: usize, sample: f32, length_frames: u64) -> Box<TimelineClip> {
    TimelineClip::new(
        clip_id,
        vec![sample; length_frames as usize].into(),
        vec![sample; length_frames as usize].into(),
        ClipPlacement {
            start_frame: 0,
            source_offset_frames: 0,
            length_frames,
        },
        ClipPlayback::at_gain(1.0),
    )
}

pub(super) fn zero_delay() -> Box<CompensationDelay> {
    Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES))
}

pub(super) fn render_block(
    graph: &mut TimelineGraph,
    block_start: u64,
    frames: usize,
) -> (Vec<f32>, Vec<f32>) {
    let mut left = vec![0.0; frames];
    let mut right = vec![0.0; frames];
    graph.render(
        block_start,
        frames,
        true,
        &mut NoDevices,
        &mut left,
        &mut right,
    );
    (left, right)
}

pub(super) fn render_until_gates_settle(
    graph: &mut TimelineGraph,
    start_frame: &mut u64,
    frames: usize,
) -> (Vec<f32>, Vec<f32>) {
    // Gate time constant is 5 ms (~240 frames at 48 kHz); 4096 frames is
    // well past GATE_SETTLED_EPSILON.
    let mut last = (Vec::new(), Vec::new());
    let mut rendered = 0usize;
    while rendered < 4096 {
        last = render_block(graph, *start_frame, frames);
        *start_frame += frames as u64;
        rendered += frames;
    }
    last
}
