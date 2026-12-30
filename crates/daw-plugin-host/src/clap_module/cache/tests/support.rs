//! Shared CLAP module cache fixtures for the cache tests.

use super::*;

pub(super) struct FakePayload {
    on_drop: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl FakePayload {
    pub(super) fn empty() -> Self {
        Self {
            on_drop: Mutex::new(None),
        }
    }

    pub(super) fn with_drop(on_drop: impl FnOnce() + Send + 'static) -> Self {
        Self {
            on_drop: Mutex::new(Some(Box::new(on_drop))),
        }
    }
}

impl Drop for FakePayload {
    fn drop(&mut self) {
        if let Some(on_drop) = self
            .on_drop
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
        {
            on_drop();
        }
    }
}

pub(super) struct FakeModule<F> {
    payload: Option<FakePayload>,
    registration: Option<CacheRegistration<Self, F>>,
}

impl<F> Drop for FakeModule<F> {
    fn drop(&mut self) {
        let payload = self.payload.take();
        match self.registration.take() {
            Some(registration) => registration.teardown(|| drop(payload)),
            None => drop(payload),
        }
    }
}

pub(super) fn unchanged() -> Result<(), ClapModuleError> {
    Ok(())
}

pub(super) fn open_fake<F: Clone + PartialEq>(
    cache: &Arc<SharedModuleCache<FakeModule<F>, F>>,
    key: PathBuf,
    fingerprint: impl FnOnce() -> Result<F, ClapModuleError>,
    load: impl FnOnce() -> Result<FakePayload, ClapModuleError>,
) -> Result<Arc<FakeModule<F>>, ClapModuleError> {
    cache.open(key, fingerprint, load, |payload, registration| FakeModule {
        payload: Some(payload),
        registration: Some(registration),
    })
}
