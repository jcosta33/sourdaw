use std::collections::HashMap;
#[cfg(test)]
use std::fs;
use std::path::PathBuf;
use std::sync::{OnceLock, RwLock, RwLockReadGuard, RwLockWriteGuard};

use serde_json::Value;

use super::types::{AgentAssetMetadata, AgentAssetSagaError, AgentWorkOwner, AssetHandleMode};
use crate::commands::filesystem::ipc_temp_dir;

/// Prefix every handle id carries, so a caller cannot pass a path where a
/// handle belongs and have it read as one.
pub(super) const HANDLE_ID_PREFIX: &str = "asset-handle-";

/// Prefix every saga id carries, for the same reason.
const SAGA_ID_PREFIX: &str = "asset-saga-";

/// Directory under the IPC scratch root that staged export bytes live in.
const STAGING_DIR_NAME: &str = "agent-asset-saga";

pub(super) const OPERATION_REGISTER_HANDLE: &str = "register-handle";
pub(super) const OPERATION_IMPORT: &str = "import";
pub(super) const OPERATION_STAGE_EXPORT: &str = "stage-export";
pub(super) const OPERATION_FINALIZE_EXPORT: &str = "finalize-export";
pub(super) const OPERATION_CLEANUP: &str = "cleanup";

/// A path this process resolved once, for as long as the registry keeps
/// admitting it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AssetHandle {
    pub(crate) canonical: PathBuf,
    pub(crate) mode: AssetHandleMode,
}

/// What an imported asset's content address resolves to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RegisteredAsset {
    pub(crate) handle_id: String,
    pub(crate) metadata: AgentAssetMetadata,
}

/// One staged export, between its bytes landing and the destination changing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct SagaRow {
    pub(super) owner: AgentWorkOwner,
    /// `None` once the staged bytes are gone — finalized, cleaned up, or never
    /// kept. It is also what tells the sweep which staged files are still live.
    pub(super) staged_path: Option<PathBuf>,
    pub(super) destination_handle: String,
    pub(super) expected_sha256: String,
    pub(super) finalize_owner: Option<String>,
    pub(super) cleanup_owner: Option<String>,
}

static HANDLES: OnceLock<RwLock<HashMap<String, AssetHandle>>> = OnceLock::new();
static ASSETS: OnceLock<RwLock<HashMap<String, RegisteredAsset>>> = OnceLock::new();
static SAGAS: OnceLock<RwLock<HashMap<String, SagaRow>>> = OnceLock::new();

fn handles() -> &'static RwLock<HashMap<String, AssetHandle>> {
    HANDLES.get_or_init(|| RwLock::new(HashMap::new()))
}

fn assets() -> &'static RwLock<HashMap<String, RegisteredAsset>> {
    ASSETS.get_or_init(|| RwLock::new(HashMap::new()))
}

fn sagas() -> &'static RwLock<HashMap<String, SagaRow>> {
    SAGAS.get_or_init(|| RwLock::new(HashMap::new()))
}

pub(super) fn read_handles() -> RwLockReadGuard<'static, HashMap<String, AssetHandle>> {
    handles()
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(super) fn write_handles() -> RwLockWriteGuard<'static, HashMap<String, AssetHandle>> {
    handles()
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
pub(super) fn read_assets() -> RwLockReadGuard<'static, HashMap<String, RegisteredAsset>> {
    assets()
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(super) fn write_assets() -> RwLockWriteGuard<'static, HashMap<String, RegisteredAsset>> {
    assets()
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
pub(super) fn read_sagas() -> RwLockReadGuard<'static, HashMap<String, SagaRow>> {
    sagas()
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(super) fn write_sagas() -> RwLockWriteGuard<'static, HashMap<String, SagaRow>> {
    sagas()
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// What an asset id resolves to, for tests.
#[cfg(test)]
pub(crate) fn registered_asset(asset_id: &str) -> Option<RegisteredAsset> {
    read_assets().get(asset_id).cloned()
}

/// How many sagas the table still holds, so a test can prove a terminal row
/// is eventually released rather than accumulating for the life of the
/// process.
#[cfg(test)]
pub(super) fn saga_row_count() -> usize {
    read_sagas().len()
}

/// Install an explicit handle set for the duration of `body`, for tests only.
///
/// The three maps and the staging directory are process-global, so the swap is
/// serialized: two tests holding different handle sets at once would each see
/// the other's, and the orphan sweep would reach the other's staged files.
#[cfg(test)]
pub(crate) fn with_handles_for_test<T>(
    handles: HashMap<String, AssetHandle>,
    body: impl FnOnce() -> T,
) -> T {
    use std::sync::Mutex;

    static TEST_LOCK: Mutex<()> = Mutex::new(());
    let _serialized = TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    let reset = || {
        write_assets().clear();
        write_sagas().clear();
        let _ = fs::remove_dir_all(staging_root().unwrap());
    };

    reset();
    *write_handles() = handles;
    let outcome = body();
    write_handles().clear();
    reset();
    outcome
}

/// Where staged export bytes live: inside the IPC scratch root, which is the
/// app's own storage rather than anywhere the user keeps work.
pub(super) fn staging_root() -> Result<PathBuf, AgentAssetSagaError> {
    Ok(ipc_temp_dir()
        .map_err(AgentAssetSagaError::Filesystem)?
        .join(STAGING_DIR_NAME))
}

pub(super) fn staged_path_for(saga_id: &str) -> Result<PathBuf, AgentAssetSagaError> {
    Ok(staging_root()?.join(format!("{saga_id}.tmp")))
}

pub(super) fn new_handle_id() -> String {
    format!("{HANDLE_ID_PREFIX}{}", uuid::Uuid::new_v4())
}

pub(super) fn new_saga_id() -> String {
    format!("{SAGA_ID_PREFIX}{}", uuid::Uuid::new_v4())
}

/// Refuse anything that is not this module's own id shape, before it is used
/// to look anything up.
///
/// A prefix test alone would admit `asset-handle-../../etc/passwd`; parsing the
/// remainder as a UUID is what makes the id a name this process minted rather
/// than a string a caller composed. Nothing downstream builds a path from a
/// caller-supplied id, and this keeps it that way by construction.
pub(super) fn validate_handle_id(handle_id: &str) -> Result<(), AgentAssetSagaError> {
    let suffix = handle_id
        .strip_prefix(HANDLE_ID_PREFIX)
        .ok_or(AgentAssetSagaError::MalformedHandleId)?;
    uuid::Uuid::parse_str(suffix).map_err(|_| AgentAssetSagaError::MalformedHandleId)?;
    Ok(())
}

pub(super) fn parse_owner(owner: Value) -> Result<AgentWorkOwner, AgentAssetSagaError> {
    serde_json::from_value(owner).map_err(AgentAssetSagaError::MalformedOwner)
}

/// A 64-character lowercase hex digest and nothing else.
///
/// Lowercase specifically: the digests this module produces are lowercase, and
/// admitting an uppercase spelling would make two strings for one digest that
/// compare unequal everywhere the comparison is a string comparison.
pub(super) fn validate_sha256(expected: &str) -> Result<(), AgentAssetSagaError> {
    let is_lower_hex = expected
        .bytes()
        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    if expected.len() != 64 || !is_lower_hex {
        return Err(AgentAssetSagaError::MalformedSha256);
    }
    Ok(())
}

pub(super) fn hex_digest(bytes: impl AsRef<[u8]>) -> String {
    bytes
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
