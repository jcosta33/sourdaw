use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::super::state::hex_digest;
use super::super::types::{AgentAssetSagaReceipt, AgentWorkOwner};
use super::super::{
    agent_asset_cleanup, agent_asset_finalize_export, agent_asset_import,
    agent_asset_register_handle, agent_asset_stage_export, with_handles_for_test,
};
use crate::commands::filesystem::grant_registry::{with_grants_for_test, FileGrant, GrantMode};
use crate::commands::filesystem::ipc_temp_dir;

/// A directory outside every built-in root, so what admits a path in a test
/// is the grant the test installed and nothing the developer's machine
/// happens to have.
pub(super) struct TestDir {
    path: PathBuf,
}

impl TestDir {
    pub(super) fn create() -> Self {
        let path =
            std::env::temp_dir().join(format!("sourdaw-agent-asset-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&path).expect("test directory should be created");
        let canonical = path
            .canonicalize()
            .expect("test directory should canonicalize");
        Self { path: canonical }
    }

    pub(super) fn file(&self, name: &str, bytes: &[u8]) -> PathBuf {
        let path = self.path.join(name);
        fs::write(&path, bytes).expect("test file should be written");
        path
    }

    pub(super) fn join(&self, name: &str) -> PathBuf {
        self.path.join(name)
    }

    pub(super) fn grant(&self, mode: GrantMode) -> FileGrant {
        FileGrant {
            canonical: self.path.clone(),
            mode,
            recursive: true,
        }
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// An existing file inside a built-in root (`ipc_temp_dir()`), for the one
/// test that needs a path `ensure_allowed_root` admits without any grant
/// at all, so the grant it withholds is `register_handle`'s own.
pub(super) struct BuiltInRootFile {
    path: PathBuf,
}

impl BuiltInRootFile {
    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    pub(super) fn create() -> Self {
        let directory = ipc_temp_dir().unwrap();
        fs::create_dir_all(&directory).expect("ipc temp dir should be creatable");
        let path = directory.join(format!(
            "agent-asset-saga-builtin-{}.bin",
            uuid::Uuid::new_v4()
        ));
        fs::write(&path, b"builtin-root-bytes").expect("test file should be written");
        Self { path }
    }
}

impl Drop for BuiltInRootFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub(super) fn owner_named(lease_id: &str) -> AgentWorkOwner {
    AgentWorkOwner {
        run_id: "run-77".to_string(),
        work_id: "work-31".to_string(),
        lease_id: lease_id.to_string(),
        cancellation_generation: 4,
    }
}

pub(super) fn owner_value(owner: &AgentWorkOwner) -> Value {
    serde_json::to_value(owner).expect("owner should serialize")
}

pub(super) fn no_declaration() -> Value {
    serde_json::json!({})
}

pub(super) fn authorization(overwrite: bool) -> Value {
    serde_json::json!({ "overwrite": overwrite })
}

/// Hold both process-global swaps in one order for every test, so the
/// handle map, the asset register, the saga table, the staging root and
/// the grant registry are all this test's own.
pub(super) fn in_saga_session<T>(grants: Vec<FileGrant>, body: impl FnOnce() -> T) -> T {
    with_handles_for_test(HashMap::new(), || with_grants_for_test(grants, body))
}

pub(super) fn register(path: &Path, mode: &str, owner: &AgentWorkOwner) -> AgentAssetSagaReceipt {
    crate::block_on_test(agent_asset_register_handle(
        path.to_string_lossy().into_owned(),
        mode.to_string(),
        owner_value(owner),
    ))
    .expect("register_handle should answer with a receipt")
}

pub(super) fn handle_for(path: &Path, mode: &str, owner: &AgentWorkOwner) -> String {
    register(path, mode, owner)
        .handle_id
        .expect("a granted path should mint a handle")
}

pub(super) fn import(
    handle_id: &str,
    owner: &AgentWorkOwner,
    declared: Value,
) -> AgentAssetSagaReceipt {
    crate::block_on_test(agent_asset_import(
        handle_id.to_string(),
        owner_value(owner),
        declared,
    ))
    .expect("import should answer with a receipt")
}

pub(super) fn stage(
    handle_id: &str,
    owner: &AgentWorkOwner,
    expected_sha256: &str,
    data: &[u8],
) -> AgentAssetSagaReceipt {
    crate::block_on_test(agent_asset_stage_export(
        handle_id.to_string(),
        owner_value(owner),
        expected_sha256.to_string(),
        data,
    ))
    .expect("stage_export should answer with a receipt")
}

pub(super) fn finalize(
    saga_id: &str,
    owner: &AgentWorkOwner,
    overwrite: bool,
) -> AgentAssetSagaReceipt {
    crate::block_on_test(agent_asset_finalize_export(
        saga_id.to_string(),
        owner_value(owner),
        authorization(overwrite),
    ))
    .expect("finalize_export should answer with a receipt")
}

pub(super) fn cleanup(saga_id: Option<&str>, owner: &AgentWorkOwner) -> AgentAssetSagaReceipt {
    crate::block_on_test(agent_asset_cleanup(
        saga_id.map(str::to_string),
        owner_value(owner),
    ))
    .expect("cleanup should answer with a receipt")
}

pub(super) fn digest_of(bytes: &[u8]) -> String {
    hex_digest(Sha256::digest(bytes))
}

pub(super) fn write_test_wav(path: &Path, sample_rate: u32) {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut writer = hound::WavWriter::create(path, spec).expect("WAV writer should open");
    for sample in 0_i16..64 {
        writer.write_sample(sample).expect("sample should write");
    }
    writer.finalize().expect("WAV should finalize");
}
