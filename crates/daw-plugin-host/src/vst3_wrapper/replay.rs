use std::sync::atomic::{AtomicUsize, Ordering};

const VST3_WRITE_LIMIT: usize = usize::MAX / 2;

#[derive(Default)]
pub struct Vst3ValidityFence {
    issued: AtomicUsize,
    settled: AtomicUsize,
}

pub struct Vst3ValidityTurn<'a>(&'a Vst3ValidityFence);

impl Drop for Vst3ValidityTurn<'_> {
    fn drop(&mut self) {
        self.0.settled.fetch_add(1, Ordering::SeqCst);
    }
}

impl Vst3ValidityFence {
    #[cfg(any(test, feature = "engine-owned-command-fixture"))]
    pub fn terminal_fixture() -> Self {
        Self {
            issued: AtomicUsize::new(VST3_WRITE_LIMIT),
            settled: AtomicUsize::new(VST3_WRITE_LIMIT),
        }
    }

    pub fn enter(&self) -> Option<Vst3ValidityTurn<'_>> {
        if self.issued.load(Ordering::SeqCst) >= VST3_WRITE_LIMIT {
            return None;
        }
        self.issued.fetch_add(1, Ordering::SeqCst);
        Some(Vst3ValidityTurn(self))
    }

    pub fn quiescent_cut(&self) -> Option<usize> {
        // An issuance between these samples changes the second; later changes require a recheck.
        let settled = self.settled.load(Ordering::SeqCst);
        let issued = self.issued.load(Ordering::SeqCst);
        (settled == issued && issued < VST3_WRITE_LIMIT).then_some(issued)
    }
}

#[derive(Default)]
pub struct Vst3WriteFence {
    writes: Vst3ValidityFence,
    pub lifecycle: Vst3ValidityFence,
    pub transfer: Vst3ValidityFence,
}

pub type Vst3WriteTurn<'a> = Vst3ValidityTurn<'a>;

impl Vst3WriteFence {
    pub fn enter(&self) -> Option<Vst3WriteTurn<'_>> {
        self.writes.enter()
    }

    pub fn quiescent_cut(&self) -> Option<usize> {
        self.writes.quiescent_cut()
    }
}
