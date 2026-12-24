//! A blocking GitHub REST client: the same endpoints, retries and quirks as
//! the web app's `src/github/client.ts`.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::thread::sleep;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::config::{pool_key_id, repo_key_id, PoolConfig};
use crate::crypt::{altered, Cipher};

pub const API: &str = "https://api.github.com";
pub const META_PATH: &str = ".nubes/meta.json";
/// FORMAT.md version of an encrypted folder (pqbox), a member of a pool included.
const ENCRYPTED_FORMAT_VERSION: u32 = 4;
/// FORMAT.md version of a member of a pool (plain or encrypted).
pub const POOL_FORMAT_VERSION: u32 = 3;
const BODY_LIMIT: u64 = 256 * 1024 * 1024;

/// A non-2xx answer from GitHub.
#[derive(Debug)]
pub struct StatusError {
    pub status: u16,
    pub message: String,
    pub path: String,
}

impl fmt::Display for StatusError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let hint = match self.status {
            401 => " (the token is invalid or expired: run `nubes login`)",
            403 => " (the token lacks a permission: Contents read and write on this repository)",
            404 => " (no such repository, or the token cannot see it)",
            _ => "",
        };
        write!(
            f,
            "GitHub {} on {}: {}{hint}",
            self.status, self.path, self.message
        )
    }
}

impl std::error::Error for StatusError {}

/// The branch moved between reading it and updating it.
#[derive(Debug)]
pub struct RefMoved;

impl fmt::Display for RefMoved {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("the branch moved while committing")
    }
}

impl std::error::Error for RefMoved {}

/// What nubes reads of a repository.
#[derive(Debug, Clone)]
pub struct RepoInfo {
    pub default_branch: String,
    /// Only when GitHub says so: false when the answer does not tell.
    pub private: bool,
    /// What the account may do (a fine-grained token may still be read-only: see `can_write`).
    pub can_push: bool,
    /// In bytes, as GitHub reports it: updated a while after changes, every version counts.
    pub size: u64,
}

impl RepoInfo {
    fn from_json(v: &Value) -> Self {
        Self {
            default_branch: v["default_branch"].as_str().unwrap_or("main").to_string(),
            private: v["private"].as_bool() == Some(true),
            can_push: v["permissions"]["push"].as_bool().unwrap_or(true),
            size: v["size"].as_u64().unwrap_or(0) * 1024,
        }
    }
}

pub fn status_of(err: &anyhow::Error) -> Option<u16> {
    err.downcast_ref::<StatusError>().map(|e| e.status)
}

#[derive(Debug, Clone, Deserialize)]
pub struct TreeEntry {
    pub path: String,
    pub mode: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub sha: String,
    #[serde(default)]
    pub size: Option<u64>,
}

/// A change in a commit; `sha: None` deletes the path.
#[derive(Debug, Clone)]
pub struct Change {
    pub path: String,
    pub mode: String,
    pub sha: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Commit {
    pub sha: String,
    pub message: String,
    pub date: String,
    pub author: String,
}

/// The answer to a conditional read of the branch.
#[derive(Debug, PartialEq, Eq)]
pub enum Poll {
    NotModified,
    Changed {
        head: Option<String>,
        etag: Option<String>,
    },
}

pub struct GitHub {
    agent: ureq::Agent,
    api: String,
    token: String,
}

enum Body<'a> {
    None,
    Json(&'a Value),
}

impl GitHub {
    pub fn new(token: String, api: Option<String>) -> Self {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .timeout_connect(Some(Duration::from_secs(20)))
            .timeout_global(Some(Duration::from_secs(600)))
            .user_agent(concat!("nubes-cli/", env!("CARGO_PKG_VERSION")))
            .build()
            .into();
        let api = api.unwrap_or_else(|| API.to_string());
        Self {
            agent,
            api: api.trim_end_matches('/').to_string(),
            token,
        }
    }

    fn send(&self, method: &str, path: &str, body: Body<'_>, accept: &str) -> Result<Vec<u8>> {
        let url = format!("{}{}", self.api, path);
        let idempotent = method == "GET" || path.ends_with("/git/blobs");
        let auth = format!("Bearer {}", self.token);
        for attempt in 0u32.. {
            let result = match (method, &body) {
                ("GET", _) => self
                    .agent
                    .get(&url)
                    .header("accept", accept)
                    .header("authorization", &auth)
                    .header("x-github-api-version", "2022-11-28")
                    .call(),
                (m, b) => {
                    let req = match m {
                        "POST" => self.agent.post(&url),
                        "PATCH" => self.agent.patch(&url),
                        "PUT" => self.agent.put(&url),
                        other => return Err(anyhow!("unsupported method {other}")),
                    }
                    .header("accept", accept)
                    .header("authorization", &auth)
                    .header("x-github-api-version", "2022-11-28");
                    match b {
                        Body::Json(v) => req.send_json(v),
                        Body::None => req.send_empty(),
                    }
                }
            };
            let mut res = match result {
                Ok(r) => r,
                Err(e) if idempotent && attempt < 3 => {
                    eprintln!("network error ({e}), retrying");
                    sleep(Duration::from_secs(1 << attempt));
                    continue;
                }
                Err(e) => return Err(anyhow!(e).context(format!("{method} {path}"))),
            };
            let status = res.status().as_u16();
            if (200..300).contains(&status) {
                return res
                    .body_mut()
                    .with_config()
                    .limit(BODY_LIMIT)
                    .read_to_vec()
                    .with_context(|| format!("reading {path}"));
            }
            let header = |name: &str| -> Option<String> {
                res.headers()
                    .get(name)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string)
            };
            if let Some(wait) = retry_delay(
                status,
                attempt,
                idempotent,
                header("retry-after"),
                header("x-ratelimit-remaining"),
                header("x-ratelimit-reset"),
            ) {
                eprintln!("GitHub asked to slow down, waiting {}s", wait.as_secs());
                sleep(wait);
                continue;
            }
            let text = res
                .body_mut()
                .with_config()
                .limit(1024 * 1024)
                .read_to_string()
                .unwrap_or_default();
            let message = serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| v["message"].as_str().map(str::to_string))
                .unwrap_or(text);
            return Err(StatusError {
                status,
                message,
                path: path.to_string(),
            }
            .into());
        }
        unreachable!()
    }

    fn json(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value> {
        let body = body.map_or(Body::None, Body::Json);
        let bytes = self.send(method, path, body, "application/vnd.github+json")?;
        serde_json::from_slice(&bytes).with_context(|| format!("decoding {path}"))
    }

    pub fn user(&self) -> Result<String> {
        let v = self.json("GET", "/user", None)?;
        Ok(v["login"].as_str().unwrap_or_default().to_string())
    }

    /// The repository, or None if it does not exist (or the token cannot see it).
    pub fn repo_info(&self, full: &str) -> Result<Option<RepoInfo>> {
        match self.json("GET", &format!("/repos/{full}"), None) {
            Ok(v) => Ok(Some(RepoInfo::from_json(&v))),
            Err(e) if status_of(&e) == Some(404) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Creates a private repository on the token's account; None if one of
    /// that name exists already (another device may just have created it).
    pub fn create_repo(&self, name: &str, description: &str) -> Result<Option<RepoInfo>> {
        let body = json!({
            "name": name,
            "description": description,
            "private": true,
            "auto_init": false,
            "has_issues": false,
            "has_projects": false,
            "has_wiki": false,
        });
        match self.json("POST", "/user/repos", Some(&body)) {
            Ok(v) => Ok(Some(RepoInfo::from_json(&v))),
            Err(e) if status_of(&e) == Some(422) => Ok(None),
            Err(e) if matches!(status_of(&e), Some(403 | 404)) => Err(e.context(format!(
                "cannot create the repository {name}: the token needs access to “All repositories” and the “Administration” permission set to “Read and write”"
            ))),
            Err(e) => Err(e),
        }
    }

    /// Whether the token can really write:`permissions.push` describes the
    /// account, not a fine-grained token. Creates an empty blob (harmless,
    /// never referenced), refused with 403 for a Contents: Read token. An
    /// empty repository refuses the git data API (409): nothing to check yet.
    pub fn can_write(&self, full: &str) -> Result<bool> {
        match self.create_blob(full, b"") {
            Ok(_) => Ok(true),
            Err(e) if status_of(&e) == Some(409) => Ok(true),
            Err(e) if matches!(status_of(&e), Some(403 | 404)) => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// The branch's commit, or None if there is none (no such branch yet, or
    /// an empty repository). A repository that is gone, or that the token no
    /// longer sees, answers 404 as well: that one is an error, or its files
    /// would all look deleted.
    pub fn head(&self, full: &str, branch: &str) -> Result<Option<String>> {
        match self.json(
            "GET",
            &format!("/repos/{full}/git/ref/heads/{}", enc_ref(branch)),
            None,
        ) {
            Ok(v) => Ok(v["object"]["sha"].as_str().map(str::to_string)),
            Err(e) if status_of(&e) == Some(409) => Ok(None),
            Err(e) if status_of(&e) == Some(404) && self.repo_info(full)?.is_some() => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// The branch's commit, asked with the ETag of the previous answer: an
    /// unchanged branch answers 304, which costs no rate limit. Falls back to
    /// a plain `head` for anything unexpected.
    pub fn head_if_changed(&self, full: &str, branch: &str, etag: Option<&str>) -> Result<Poll> {
        let url = format!(
            "{}/repos/{full}/git/ref/heads/{}",
            self.api,
            enc_ref(branch)
        );
        let mut req = self
            .agent
            .get(&url)
            .header("accept", "application/vnd.github+json")
            .header("authorization", &format!("Bearer {}", self.token))
            .header("x-github-api-version", "2022-11-28");
        if let Some(e) = etag {
            req = req.header("if-none-match", e);
        }
        let Ok(mut res) = req.call() else {
            return Ok(Poll::Changed {
                head: self.head(full, branch)?,
                etag: None,
            });
        };
        let status = res.status().as_u16();
        if status == 304 {
            return Ok(Poll::NotModified);
        }
        if status == 200 {
            let etag = res
                .headers()
                .get("etag")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let v: Value = res.body_mut().read_json()?;
            return Ok(Poll::Changed {
                head: v["object"]["sha"].as_str().map(str::to_string),
                etag,
            });
        }
        Ok(Poll::Changed {
            head: self.head(full, branch)?,
            etag: None,
        })
    }

    pub fn commit_tree(&self, full: &str, commit: &str) -> Result<String> {
        let v = self.json("GET", &format!("/repos/{full}/git/commits/{commit}"), None)?;
        v["tree"]["sha"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| anyhow!("commit {commit} has no tree"))
    }

    /// Whether the repository has this commit, on a branch or not.
    pub fn has_commit(&self, full: &str, commit: &str) -> Result<bool> {
        match self.commit_tree(full, commit) {
            Ok(_) => Ok(true),
            Err(e) if status_of(&e) == Some(404) => Ok(false),
            Err(e) => Err(e),
        }
    }

    pub fn tree(&self, full: &str, tree: &str) -> Result<Vec<TreeEntry>> {
        let v = self.json(
            "GET",
            &format!("/repos/{full}/git/trees/{tree}?recursive=1"),
            None,
        )?;
        if !v["truncated"].as_bool().unwrap_or(false) {
            return Ok(serde_json::from_value(v["tree"].clone())?);
        }
        let mut out = Vec::new();
        self.walk(full, tree, "", &mut out)?;
        Ok(out)
    }

    fn walk(&self, full: &str, tree: &str, prefix: &str, out: &mut Vec<TreeEntry>) -> Result<()> {
        let v = self.json("GET", &format!("/repos/{full}/git/trees/{tree}"), None)?;
        if v["truncated"].as_bool().unwrap_or(false) {
            // The files left out would look deleted.
            let at = if prefix.is_empty() {
                "the top folder"
            } else {
                prefix
            };
            bail!("GitHub cannot list all the files of {at} in {full}: there are too many in one folder. Nothing was changed");
        }
        let entries: Vec<TreeEntry> = serde_json::from_value(v["tree"].clone())?;
        for mut e in entries {
            if !prefix.is_empty() {
                e.path = format!("{prefix}/{}", e.path);
            }
            let sub = (e.kind == "tree").then(|| (e.sha.clone(), e.path.clone()));
            out.push(e);
            if let Some((sha, path)) = sub {
                self.walk(full, &sha, &path, out)?;
            }
        }
        Ok(())
    }

    pub fn blob(&self, full: &str, sha: &str) -> Result<Vec<u8>> {
        self.send(
            "GET",
            &format!("/repos/{full}/git/blobs/{sha}"),
            Body::None,
            "application/vnd.github.raw+json",
        )
    }

    pub fn create_blob(&self, full: &str, data: &[u8]) -> Result<String> {
        let body = json!({
            "content": base64::engine::general_purpose::STANDARD.encode(data),
            "encoding": "base64",
        });
        let v = self.json("POST", &format!("/repos/{full}/git/blobs"), Some(&body))?;
        v["sha"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| anyhow!("no sha for the new blob"))
    }

    pub fn create_tree(&self, full: &str, base: &str, changes: &[Change]) -> Result<String> {
        let tree: Vec<Value> = changes
            .iter()
            .map(|c| json!({ "path": c.path, "mode": c.mode, "type": "blob", "sha": c.sha }))
            .collect();
        let body = json!({ "base_tree": base, "tree": tree });
        let v = self.json("POST", &format!("/repos/{full}/git/trees"), Some(&body))?;
        v["sha"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| anyhow!("no sha for the new tree"))
    }

    pub fn create_commit(
        &self,
        full: &str,
        message: &str,
        tree: &str,
        parent: &str,
    ) -> Result<String> {
        let body = json!({ "message": message, "tree": tree, "parents": [parent] });
        let v = self.json("POST", &format!("/repos/{full}/git/commits"), Some(&body))?;
        v["sha"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| anyhow!("no sha for the new commit"))
    }

    /// Fast-forward only; `RefMoved` if someone else moved the branch.
    pub fn update_ref(&self, full: &str, branch: &str, commit: &str) -> Result<()> {
        let body = json!({ "sha": commit, "force": false });
        match self.json(
            "PATCH",
            &format!("/repos/{full}/git/refs/heads/{}", enc_ref(branch)),
            Some(&body),
        ) {
            Ok(_) => Ok(()),
            Err(e) if matches!(status_of(&e), Some(409 | 422)) => Err(RefMoved.into()),
            Err(e) => Err(e),
        }
    }

    /// Creates one file through the contents API (works on an empty repository).
    pub fn put_file(
        &self,
        full: &str,
        branch: &str,
        path: &str,
        data: &[u8],
        message: &str,
    ) -> Result<()> {
        let body = json!({
            "message": message,
            "content": base64::engine::general_purpose::STANDARD.encode(data),
            "branch": branch,
        });
        self.json(
            "PUT",
            &format!("/repos/{full}/contents/{}", enc_path(path)),
            Some(&body),
        )?;
        Ok(())
    }

    /// The blob id of `path` at `rev`, or None.
    pub fn file_at(&self, full: &str, path: &str, rev: &str) -> Result<Option<String>> {
        match self.json(
            "GET",
            &format!("/repos/{full}/contents/{}?ref={}", enc_path(path), enc(rev)),
            None,
        ) {
            Ok(v) if v["type"] == "file" => Ok(v["sha"].as_str().map(str::to_string)),
            Ok(_) => Ok(None),
            Err(e) if status_of(&e) == Some(404) => Ok(None),
            Err(e) => Err(e),
        }
    }

    pub fn history(
        &self,
        full: &str,
        branch: &str,
        path: &str,
        limit: usize,
    ) -> Result<Vec<Commit>> {
        let mut q = format!("sha={}&per_page={}", enc(branch), limit.clamp(1, 100));
        if !path.is_empty() {
            q.push_str(&format!("&path={}", enc(path)));
        }
        let v = self.json("GET", &format!("/repos/{full}/commits?{q}"), None)?;
        let list = v.as_array().cloned().unwrap_or_default();
        Ok(list
            .iter()
            .map(|c| Commit {
                sha: c["sha"].as_str().unwrap_or_default().to_string(),
                message: c["commit"]["message"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
                date: c["commit"]["author"]["date"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
                author: c["author"]["login"]
                    .as_str()
                    .or_else(|| c["commit"]["author"]["name"].as_str())
                    .unwrap_or_default()
                    .to_string(),
            })
            .collect())
    }
}

fn retry_delay(
    status: u16,
    attempt: u32,
    idempotent: bool,
    retry_after: Option<String>,
    remaining: Option<String>,
    reset: Option<String>,
) -> Option<Duration> {
    if attempt >= 3 {
        return None;
    }
    let after: u64 = retry_after.and_then(|s| s.trim().parse().ok()).unwrap_or(0);
    if (status == 403 || status == 429) && after > 0 {
        return (after <= 60).then(|| Duration::from_secs(after));
    }
    if status == 403 && remaining.as_deref() == Some("0") {
        let reset: u64 = reset.and_then(|s| s.parse().ok())?;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_secs();
        let wait = reset.saturating_sub(now);
        return (wait <= 60).then(|| Duration::from_secs(wait + 1));
    }
    if status == 429 {
        return Some(Duration::from_secs(2 << attempt));
    }
    if idempotent && status >= 500 {
        return Some(Duration::from_secs(1 << attempt));
    }
    None
}

fn enc(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn enc_path(p: &str) -> String {
    p.split('/').map(enc).collect::<Vec<_>>().join("/")
}

fn enc_ref(r: &str) -> String {
    enc_path(r)
}

#[derive(Debug, Clone)]
pub struct RemoteFile {
    pub sha: String,
    pub size: u64,
    pub mode: String,
}

/// nubes' own files, at the top of the nubes folder (the prefix).
pub const OWN_DIR: &str = ".nubes/";
/// An encrypted folder's key, locked by its passphrase. Its presence makes the folder encrypted.
pub const KEY_FILE: &str = ".nubes/key.json";
/// Suffix of each file of an encrypted folder: `<path>.pqbox`, a pqbox sealed box.
pub const SEALED_SUFFIX: &str = ".pqbox";
/// What each `<path>.pqbox` holds: `{ plainSha, size, blobSha }`.
pub const MANIFEST_FILE: &str = ".nubes/manifest.json";
/// The manifest version this build writes. Version 1 is still read: it holds
/// the plain ids in clear, so anyone who reads the repository can check a
/// guess of a file's content.
const MANIFEST_VERSION: u32 = 2;
/// An encrypted folder of format version 2 (age), no longer read.
const LEGACY_KEY_FILE: &str = ".nubes/key.age";
/// How many stored files are tried, smallest first, to prove a key (one may be damaged).
const KEY_TRIES: usize = 3;
const LOCKED: &str = "this folder is encrypted and locked: run `nubes unlock`";
const FOLDER_META: &str = ".nubes/meta.json";

/// One file of an encrypted folder, as the manifest records it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sealed {
    /// The git blob id of the plain content (what the engine compares): only in version 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plain_sha: Option<String>,
    /// Version 2: `plain_sha`, sealed with the folder's key (`Cipher::seal_id`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub size: u64,
    /// The blob that stores it, encrypted, as `<path>.pqbox`.
    pub blob_sha: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Manifest {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub files: BTreeMap<String, Sealed>,
}

/// `manifest.json` as read from the repository.
fn read_manifest(data: &[u8]) -> Result<Manifest> {
    // The version first: the entries of a later one may be of another shape.
    let v: Value = serde_json::from_slice(data).context("invalid manifest")?;
    if v["version"] != 1 && v["version"] != MANIFEST_VERSION {
        bail!(
            "unsupported .nubes/manifest.json (version {}): this folder was written by another version of nubes, update nubes on this device",
            v["version"]
        );
    }
    let mut m: Manifest = serde_json::from_value(v).context("invalid manifest")?;
    // Only the id of its version counts in an entry: nubes writes no other, and
    // one left there would be taken for the true one by the next commit.
    for (path, e) in &mut m.files {
        let valid = if m.version == 1 {
            e.id = None;
            let hex = |b: u8| matches!(b, b'0'..=b'9' | b'a'..=b'f');
            (e.plain_sha.as_ref()).is_some_and(|s| s.len() == 40 && s.bytes().all(hex))
        } else {
            e.plain_sha = None;
            e.id.as_ref().is_some_and(|id| !id.is_empty())
        };
        if !valid {
            bail!(altered(path));
        }
    }
    Ok(m)
}

/// The branch as seen by nubes: files under the prefix, relative to it.
/// In an encrypted folder, paths lose their `.pqbox` and ids are those of the
/// plain content, so the engine sees the same thing in both modes.
#[derive(Debug, Default)]
pub struct RemoteState {
    pub head: Option<String>,
    pub tree: Option<String>,
    pub files: BTreeMap<String, RemoteFile>,
    /// Content already stored: never uploaded again.
    pub blobs: HashSet<String>,
    pub has_meta: bool,
    /// The blob of `.nubes/meta.json` at the repository root.
    pub meta_blob: Option<String>,
    /// Whether the folder is encrypted (it has `.nubes/key.json`).
    pub encrypted: bool,
    pub key_blob: Option<String>,
    pub manifest: Manifest,
    /// The manifest is sealed and this device had no key when it was read:
    /// `files` have their stored ids in place of the plain ones.
    pub locked: bool,
    /// Encrypted folder: plain blob id → stored blob id.
    pub stored: HashMap<String, String>,
    /// Encrypted folder: files nubes did not write (no manifest entry): left alone.
    pub foreign: Vec<String>,
}

/// A folder known as encrypted has no key file any more, in `repo`.
pub fn no_longer_encrypted(repo: &str) -> anyhow::Error {
    anyhow::anyhow!("this folder was encrypted and its .nubes/key.json is no longer in the repository {repo}: nothing was sent. Restore that file from the repository's history. If you made the folder again without encryption on purpose, run `nubes lock`, delete the local .nubes folder and run `nubes init` again")
}

pub struct Remote<'a> {
    pub gh: &'a GitHub,
    pub full: String,
    pub branch: String,
    pub prefix: String,
    /// Under which name this device keeps the folder's key (`Config::key_id`).
    key_id: (String, String),
    /// Where nubes up to 2.0.6 kept it (`Config::old_key_id`).
    old_key_id: Option<(String, String)>,
    /// Member of a pool: the pool and its index, written into its meta.json.
    pool: Option<(PoolConfig, u32)>,
    /// The folder's key: only ever one proved to be (`find_key`, `use_key`).
    cipher: RefCell<Option<Cipher>>,
    /// The key file, by blob id, `cipher` was proved for.
    key_blob: RefCell<Option<String>>,
    /// This device keeps a key for the folder that is not proved to be its own.
    unproved: Cell<bool>,
    encrypted: Cell<bool>,
    /// The folder is known as encrypted (this device's config or key, its
    /// pool, or a state read before): `put` and `commit` then refuse to write
    /// in clear, whatever the state they are given says.
    must_be_encrypted: Cell<bool>,
    /// Plain id → (stored id, size), for content seen or uploaded in this run.
    known: RefCell<HashMap<String, (String, u64)>>,
    manifests: RefCell<HashMap<String, Manifest>>,
}

impl<'a> Remote<'a> {
    pub fn new(gh: &'a GitHub, full: &str, branch: &str, prefix: &str) -> Self {
        let prefix = prefix
            .split('/')
            .filter(|p| !p.is_empty() && *p != ".")
            .collect::<Vec<_>>()
            .join("/");
        Self {
            gh,
            full: full.to_string(),
            branch: branch.to_string(),
            key_id: repo_key_id(full, branch, &prefix),
            old_key_id: Some((full.to_string(), prefix.clone())),
            prefix,
            pool: None,
            cipher: RefCell::new(None),
            key_blob: RefCell::new(None),
            unproved: Cell::new(false),
            encrypted: Cell::new(false),
            must_be_encrypted: Cell::new(false),
            known: RefCell::new(HashMap::new()),
            manifests: RefCell::new(HashMap::new()),
        }
    }

    /// Member `index` of the pool `owner/name`: the repository `owner/name-index`.
    /// All members share one key, kept under the pool's name.
    pub fn member(gh: &'a GitHub, pool: &PoolConfig, index: u32, branch: &str) -> Self {
        let full = format!("{}/{}-{index}", pool.owner, pool.name);
        let mut r = Self::new(gh, &full, branch, "");
        r.key_id = pool_key_id(&pool.owner, &pool.name);
        r.old_key_id = None;
        r.pool = Some((pool.clone(), index));
        r
    }

    /// FORMAT.md's `.nubes/meta.json`: version 3 for a member of a pool,
    /// 4 for an encrypted folder (with its public key).
    fn meta(&self, public_key: Option<&str>) -> Value {
        let mut m = json!({
            "format": "nubes",
            "version": nubes_core::FORMAT_VERSION,
            "mode": if public_key.is_some() { "pqbox" } else { "plain" },
        });
        if let Some((pool, index)) = &self.pool {
            m["version"] = json!(POOL_FORMAT_VERSION);
            m["pool"] = json!(pool.name);
            m["index"] = json!(index);
            m["maxSize"] = json!(pool.max_size);
        }
        if let Some(k) = public_key {
            m["version"] = json!(ENCRYPTED_FORMAT_VERSION);
            m["suite"] = json!("pqbox-max");
            m["publicKey"] = json!(k);
        }
        m["createdAt"] = json!(crate::util::now_rfc3339());
        m
    }

    /// The parsed `.nubes/meta.json`, if any.
    pub fn read_meta(&self, state: &RemoteState) -> Result<Option<Value>> {
        let Some(b) = &state.meta_blob else {
            return Ok(None);
        };
        Ok(serde_json::from_slice(&self.gh.blob(&self.full, b)?).ok())
    }

    /// The key in use (a pool hands it to its other members).
    pub fn cipher_secret(&self) -> Option<String> {
        self.cipher.borrow().as_ref().map(Cipher::secret)
    }

    pub fn repo_path(&self, path: &str) -> String {
        if self.prefix.is_empty() {
            path.to_string()
        } else {
            format!("{}/{path}", self.prefix)
        }
    }

    /// Where a file is stored in the repository (`.pqbox` added in an encrypted folder).
    pub fn stored_path(&self, path: &str) -> String {
        if self.encrypted.get() {
            format!("{}{SEALED_SUFFIX}", self.repo_path(path))
        } else {
            self.repo_path(path)
        }
    }

    fn manifest(&self, sha: &str) -> Result<Manifest> {
        if let Some(m) = self.manifests.borrow().get(sha) {
            return Ok(m.clone());
        }
        let m = read_manifest(&self.gh.blob(&self.full, sha)?)?;
        self.manifests
            .borrow_mut()
            .insert(sha.to_string(), m.clone());
        Ok(m)
    }

    /// The plain id of an entry of `m`, or None while the folder is locked.
    fn plain_id(&self, m: &Manifest, path: &str, e: &Sealed) -> Result<Option<String>> {
        if m.version == 1 {
            return Ok(e.plain_sha.clone());
        }
        let id = e.id.as_deref().with_context(|| altered(path))?;
        match self.cipher.borrow().as_ref() {
            Some(c) => c.open_id(id, &e.blob_sha, path).map(Some),
            None => Ok(None),
        }
    }

    /// Whether the manifest is of an older version, to rewrite before the next change.
    pub fn outdated(&self, state: &RemoteState) -> bool {
        state.encrypted && state.manifest.version == 1 && !state.files.is_empty()
    }

    /// Rewrites an `outdated` manifest in the current version (`RefMoved` if someone else committed first).
    pub fn upgrade_manifest(&self, state: &RemoteState) -> Result<()> {
        self.commit(&[], "nubes: seal the content ids of the manifest", state)?;
        Ok(())
    }

    pub fn state(&self) -> Result<RemoteState> {
        self.read(false)
    }

    /// The branch as it is now. `damaged_ok`: an unreadable manifest counts as
    /// an empty one, and a file whose id does not open keeps its stored id. To
    /// look for older versions only, never to compare or to write.
    pub fn read(&self, damaged_ok: bool) -> Result<RemoteState> {
        let mut s = RemoteState {
            head: self.gh.head(&self.full, &self.branch)?,
            ..Default::default()
        };
        let Some(head) = s.head.clone() else {
            return Ok(s);
        };
        let tree = self.gh.commit_tree(&self.full, &head)?;
        let strip = if self.prefix.is_empty() {
            String::new()
        } else {
            format!("{}/", self.prefix)
        };
        let entries: Vec<TreeEntry> = self
            .gh
            .tree(&self.full, &tree)?
            .into_iter()
            .filter(|e| e.kind == "blob")
            .collect();
        let find = |p: &str| {
            let p = format!("{strip}{p}");
            entries.iter().find(|e| e.path == p).map(|e| e.sha.clone())
        };
        s.key_blob = find(KEY_FILE);
        if s.key_blob.is_none() && find(LEGACY_KEY_FILE).is_some() {
            bail!("this folder was encrypted with age by an older nubes, which is no longer supported: create a new encrypted folder and copy the files there");
        }
        s.encrypted = s.key_blob.is_some();
        // The manifest is only written next to a key file: it was deleted.
        if !s.encrypted && find(MANIFEST_FILE).is_some() {
            return Err(no_longer_encrypted(&self.full));
        }
        if s.encrypted {
            self.must_be_encrypted.set(true);
            if let Some(m) = find(MANIFEST_FILE) {
                s.manifest = if damaged_ok {
                    read_manifest(&self.gh.blob(&self.full, &m)?).unwrap_or_default()
                } else {
                    self.manifest(&m)?
                };
            }
            let same = self.key_blob.replace(s.key_blob.clone()) == s.key_blob;
            if !same {
                self.known.borrow_mut().clear(); // maybe stored for another key
            }
            if !same || self.cipher.borrow().is_none() {
                let tree: HashSet<(&str, &str)> = entries
                    .iter()
                    .map(|e| (e.path.as_str(), e.sha.as_str()))
                    .collect();
                self.find_key(&s.manifest, find(FOLDER_META).as_deref(), |p, m| {
                    let path = format!("{strip}{p}{SEALED_SUFFIX}");
                    tree.contains(&(path.as_str(), m.blob_sha.as_str()))
                })?;
            }
        }
        for e in entries {
            if e.path == META_PATH {
                s.has_meta = true;
                s.meta_blob = Some(e.sha.clone());
            }
            if !s.encrypted {
                s.blobs.insert(e.sha.clone());
            }
            // Symlinks are not synced, nor is nubes' own metadata.
            if e.mode == "120000" || !e.path.starts_with(&strip) {
                continue;
            }
            let rel = &e.path[strip.len()..];
            if rel.starts_with(OWN_DIR) {
                continue;
            }
            if !s.encrypted {
                s.files.insert(
                    rel.to_string(),
                    RemoteFile {
                        sha: e.sha,
                        size: e.size.unwrap_or(0),
                        mode: e.mode,
                    },
                );
                continue;
            }
            let sealed = rel
                .strip_suffix(SEALED_SUFFIX)
                .and_then(|p| s.manifest.files.get(p).map(|m| (p, m)))
                .filter(|(_, m)| m.blob_sha == e.sha);
            let Some((path, m)) = sealed else {
                s.foreign.push(rel.to_string());
                continue;
            };
            let plain = match self.plain_id(&s.manifest, path, m) {
                Err(_) if damaged_ok => None,
                id => id?,
            };
            if let Some(plain) = &plain {
                s.blobs.insert(plain.clone());
                s.stored.insert(plain.clone(), e.sha.clone());
                self.known
                    .borrow_mut()
                    .insert(plain.clone(), (e.sha.clone(), m.size));
            } else {
                s.locked = true;
            }
            s.files.insert(
                path.to_string(),
                RemoteFile {
                    sha: plain.unwrap_or(e.sha),
                    size: m.size,
                    mode: e.mode,
                },
            );
        }
        self.encrypted.set(s.encrypted);
        s.tree = Some(tree);
        Ok(s)
    }

    /// Writes `.nubes/meta.json` unless present (creating the first commit of an empty repository).
    pub fn ensure_meta(&self, state: &RemoteState) -> Result<bool> {
        if state.has_meta {
            return Ok(false);
        }
        let text = format!("{}\n", serde_json::to_string_pretty(&self.meta(None))?);
        self.gh.put_file(
            &self.full,
            &self.branch,
            META_PATH,
            text.as_bytes(),
            "nubes: initialize",
        )?;
        Ok(true)
    }

    /// `c` is the key this run just locked in `key_file`.
    fn set_new_key(&self, c: Cipher, key_file: &[u8]) {
        *self.key_blob.borrow_mut() = Some(nubes_core::git_blob_sha(key_file));
        *self.cipher.borrow_mut() = Some(c);
    }

    /// Uses `c`, taken from the folder's key file, if it opens what is stored
    /// here: the key file of another folder can be there in its place, with the
    /// same passphrase.
    pub fn use_key(&self, c: Cipher, state: &RemoteState) -> Result<()> {
        if !self.opens(&c, &state.manifest, |p, _| state.files.contains_key(p))? {
            bail!(
                "the key in .nubes/key.json opens nothing in this folder of {}: nothing was sent. Restore .nubes/key.json, or .nubes/manifest.json, from the repository's history",
                self.full
            );
        }
        *self.key_blob.borrow_mut() = state.key_blob.clone();
        *self.cipher.borrow_mut() = Some(c);
        Ok(())
    }

    /// Fails unless this device has the key of the folder as `state` shows it.
    fn check_key(&self, state: &RemoteState) -> Result<()> {
        if self.cipher.borrow().is_none() || *self.key_blob.borrow() != state.key_blob {
            bail!(LOCKED);
        }
        Ok(())
    }

    /// Takes the key this device keeps for the folder, if it is proved to be
    /// this folder's. It may not be: the name used up to 2.0.6 was the same for
    /// every branch of the repository, and a folder can be made again in the
    /// place of another. A key that is not proved is neither used nor deleted.
    fn find_key(
        &self,
        m: &Manifest,
        meta: Option<&str>,
        stored: impl Fn(&str, &Sealed) -> bool,
    ) -> Result<()> {
        self.unproved.set(false);
        // The key in use, when another key file came in the place of its own.
        if let Some(c) = self.cipher.take() {
            if self.is_key(&c, m, meta, &stored)? {
                *self.cipher.borrow_mut() = Some(c);
                return Ok(());
            }
        }
        let load = |id: &(String, String)| crate::creds::load_key(&id.0, &id.1);
        let own = load(&self.key_id)?;
        let old = match (&own, &self.old_key_id) {
            (None, Some(id)) => load(id)?,
            _ => None,
        };
        let Some(secret) = own.as_ref().or(old.as_ref()) else {
            return Ok(());
        };
        let c = match Cipher::parse(secret) {
            Ok(c) if self.is_key(&c, m, meta, &stored)? => c,
            _ => {
                self.unproved.set(true);
                return Ok(());
            }
        };
        if old.is_some() {
            // Under its own name from now on. The old entry stays, for the
            // other branches (and a failure here only means trying again).
            let _ = crate::creds::store_key(&self.key_id.0, &self.key_id.1, secret);
        }
        *self.cipher.borrow_mut() = Some(c);
        Ok(())
    }

    /// Whether `c` is the key of the folder with this manifest and this
    /// meta.json. Version 2 proves it: only that key opens its ids. Version 1,
    /// or a folder without files, does not: the public key written with the key
    /// file must be `c`'s, and a stored file must open. (Not a file alone: under
    /// a shared name, an older nubes may have added some with the wrong key.)
    fn is_key(
        &self,
        c: &Cipher,
        m: &Manifest,
        meta: Option<&str>,
        stored: impl Fn(&str, &Sealed) -> bool,
    ) -> Result<bool> {
        let sealed = m.version != 1 && !m.files.is_empty();
        if sealed && self.opens(c, m, &stored)? {
            return Ok(true);
        }
        let Some(meta) = meta else {
            return Ok(false);
        };
        let meta: Value =
            serde_json::from_slice(&self.gh.blob(&self.full, meta)?).unwrap_or_default();
        if meta["publicKey"] != c.public_key().as_str() {
            return Ok(false);
        }
        // `sealed`: the right key, for ids that were altered (`plain_id` says so).
        Ok(sealed || self.opens(c, m, &stored)?)
    }

    /// Whether `c` opens what the folder holds, true if it is empty: one of the
    /// sealed ids of `m`, or in version 1 one of the files that are `stored`.
    fn opens(
        &self,
        c: &Cipher,
        m: &Manifest,
        stored: impl Fn(&str, &Sealed) -> bool,
    ) -> Result<bool> {
        if m.version != 1 {
            return Ok(m.files.is_empty()
                || m.files.iter().any(|(path, e)| {
                    let id = e.id.as_deref().unwrap_or_default();
                    c.open_id(id, &e.blob_sha, path).is_ok()
                }));
        }
        let mut files: Vec<&Sealed> = m
            .files
            .iter()
            .filter(|(path, e)| stored(path, e))
            .map(|(_, e)| e)
            .collect();
        files.sort_by_key(|e| e.size);
        for e in files.iter().take(KEY_TRIES) {
            let data = self.gh.blob(&self.full, &e.blob_sha)?;
            let plain = c.decrypt(&data).map(|d| nubes_core::git_blob_sha(&d));
            if plain.ok() == e.plain_sha {
                return Ok(true);
            }
        }
        Ok(files.is_empty())
    }

    /// From now on, nothing is written here in clear.
    pub fn require_encrypted(&self) {
        self.must_be_encrypted.set(true);
    }

    /// Fails if writing on `state` would send content of an encrypted folder in clear.
    fn refuse_clear(&self, state: &RemoteState) -> Result<()> {
        if !state.encrypted && (self.must_be_encrypted.get() || self.cipher.borrow().is_some()) {
            return Err(no_longer_encrypted(&self.full));
        }
        Ok(())
    }

    /// Makes sure an encrypted folder can be read and written: the key this
    /// device keeps (`state` found it), or the passphrase.
    pub fn unlock(&self, state: &RemoteState) -> Result<()> {
        if !state.encrypted || self.check_key(state).is_ok() {
            return Ok(());
        }
        if self.unproved.get() {
            eprintln!(
                "the key kept on this device is not used: nothing shows that it is the key of this folder of {}",
                self.full
            );
        }
        self.ask_key(state)
    }

    /// Opens the folder with its passphrase; the key is kept for next time.
    pub fn ask_key(&self, state: &RemoteState) -> Result<()> {
        let key_blob = state.key_blob.as_deref().context("no key in this folder")?;
        let key_file = self.gh.blob(&self.full, key_blob)?;
        let pass = crate::crypt::passphrase("Passphrase of this encrypted folder: ", false)?;
        let c = Cipher::unlock(&key_file, &pass)?;
        let secret = c.secret();
        self.use_key(c, state)?;
        crate::creds::store_key(&self.key_id.0, &self.key_id.1, &secret)
    }

    /// Makes a new, empty folder encrypted: its key, locked with `passphrase`.
    pub fn init_encryption(&self, passphrase: &str) -> Result<Cipher> {
        let mut state = self.state()?;
        if self.ensure_meta(&state)? {
            state = self.state()?;
        }
        if state.encrypted {
            bail!("this folder is already encrypted");
        }
        if !state.files.is_empty() {
            bail!(
                "this folder already has {} plain file(s): encryption is for a new folder (a new repository, or repo:new-folder)",
                state.files.len()
            );
        }
        let c = Cipher::generate()?;
        let key_file = c.lock(passphrase)?;
        self.seal(&state, &key_file, &c.public_key())?;
        self.require_encrypted();
        crate::creds::store_key(&self.key_id.0, &self.key_id.1, &c.secret())?;
        self.set_new_key(Cipher::parse(&c.secret())?, &key_file);
        Ok(c)
    }

    /// Makes a new, empty member of an encrypted pool encrypted with the
    /// pool's key: the same `key.json` (locked by the same passphrase).
    pub fn adopt_key(&self, key_file: &[u8], secret: &str) -> Result<()> {
        let mut state = self.state()?;
        if self.ensure_meta(&state)? {
            state = self.state()?;
        }
        if state.encrypted {
            return Ok(()); // another device did it: the next read checks its key file
        }
        if !state.files.is_empty() {
            bail!(
                "{} has plain files: it cannot join an encrypted pool",
                self.full
            );
        }
        let c = Cipher::parse(secret)?;
        self.seal(&state, key_file, &c.public_key())?;
        self.encrypted.set(true);
        self.require_encrypted();
        self.set_new_key(c, key_file);
        Ok(())
    }

    /// Commits the key file and the encrypted folder's meta.json (not content: no guard).
    fn seal(&self, state: &RemoteState, key_file: &[u8], public_key: &str) -> Result<()> {
        let meta = format!(
            "{}\n",
            serde_json::to_string_pretty(&self.meta(Some(public_key)))?
        );
        let changes = [
            Change {
                path: self.repo_path(KEY_FILE),
                mode: "100644".into(),
                sha: Some(self.gh.create_blob(&self.full, key_file)?),
            },
            Change {
                path: self.repo_path(FOLDER_META),
                mode: "100644".into(),
                sha: Some(self.gh.create_blob(&self.full, meta.as_bytes())?),
            },
        ];
        self.write(&changes, "nubes: encrypt this folder", state)?;
        Ok(())
    }

    /// Whether `sha` (plain) is already stored.
    pub fn has(&self, sha: &str, state: &RemoteState) -> bool {
        if state.encrypted {
            state.stored.contains_key(sha) || self.known.borrow().contains_key(sha)
        } else {
            state.blobs.contains(sha)
        }
    }

    /// Stores content whose plain id is `sha` (encrypted in an encrypted folder).
    pub fn put(&self, data: &[u8], sha: &str, state: &RemoteState) -> Result<()> {
        self.refuse_clear(state)?;
        if self.has(sha, state) {
            return Ok(());
        }
        if !state.encrypted {
            let got = self.gh.create_blob(&self.full, data)?;
            if got != sha {
                bail!("GitHub stored {got}, expected {sha}");
            }
            return Ok(());
        }
        self.check_key(state)?;
        let sealed = self.with_cipher(|c| c.encrypt(data))?;
        let blob = self.gh.create_blob(&self.full, &sealed)?;
        self.known
            .borrow_mut()
            .insert(sha.to_string(), (blob, data.len() as u64));
        Ok(())
    }

    /// The plain content whose id is `sha`.
    pub fn get(&self, sha: &str) -> Result<Vec<u8>> {
        if !self.encrypted.get() {
            return self.gh.blob(&self.full, sha);
        }
        let stored = self
            .known
            .borrow()
            .get(sha)
            .map(|(b, _)| b.clone())
            .with_context(|| format!("no encrypted content for {sha}"))?;
        let data = self.gh.blob(&self.full, &stored)?;
        self.with_cipher(|c| c.decrypt(&data))
    }

    fn with_cipher<T>(&self, f: impl FnOnce(&Cipher) -> Result<T>) -> Result<T> {
        match self.cipher.borrow().as_ref() {
            Some(c) => f(c),
            None => bail!(LOCKED),
        }
    }

    /// The plain id of `path` at commit `rev`, if it existed there.
    pub fn version_at(&self, path: &str, rev: &str) -> Result<Option<String>> {
        if !self.encrypted.get() {
            return self.gh.file_at(&self.full, &self.repo_path(path), rev);
        }
        let Some(m) = self
            .gh
            .file_at(&self.full, &self.repo_path(MANIFEST_FILE), rev)?
        else {
            return Ok(None);
        };
        let m = self.manifest(&m)?;
        let Some(e) = m.files.get(path) else {
            return Ok(None);
        };
        let plain = self.plain_id(&m, path, e)?.context(LOCKED)?;
        self.known
            .borrow_mut()
            .insert(plain.clone(), (e.blob_sha.clone(), e.size));
        Ok(Some(plain))
    }

    /// Commits `changes` (nubes paths, plain ids) on `state`; `RefMoved` if the branch moved.
    /// In an encrypted folder, files go to `<path>.pqbox` and the manifest follows in the same commit.
    pub fn commit(&self, changes: &[Change], message: &str, state: &RemoteState) -> Result<String> {
        self.refuse_clear(state)?;
        let mut out: Vec<Change> = Vec::new();
        if state.encrypted {
            self.check_key(state)?;
            let mut manifest = state.manifest.clone();
            manifest.version = MANIFEST_VERSION;
            for c in changes {
                let path = format!("{}{SEALED_SUFFIX}", self.repo_path(&c.path));
                match &c.sha {
                    None => {
                        manifest.files.remove(&c.path);
                        out.push(Change { path, ..c.clone() });
                    }
                    Some(plain) => {
                        let (blob, size) = self
                            .known
                            .borrow()
                            .get(plain)
                            .cloned()
                            .with_context(|| format!("{} was not uploaded", c.path))?;
                        manifest.files.insert(
                            c.path.clone(),
                            Sealed {
                                plain_sha: Some(plain.clone()),
                                id: None,
                                size,
                                blob_sha: blob.clone(),
                            },
                        );
                        out.push(Change {
                            path,
                            mode: c.mode.clone(),
                            sha: Some(blob),
                        });
                    }
                }
            }
            // What is new, or comes from a version 1 manifest, is sealed now.
            for (path, e) in &mut manifest.files {
                if let Some(plain) = e.plain_sha.take() {
                    e.id = Some(self.with_cipher(|c| c.seal_id(&plain, &e.blob_sha, path))?);
                }
            }
            let text = format!("{}\n", serde_json::to_string_pretty(&manifest)?);
            out.push(Change {
                path: self.repo_path(MANIFEST_FILE),
                mode: "100644".into(),
                sha: Some(self.gh.create_blob(&self.full, text.as_bytes())?),
            });
        } else {
            out = changes
                .iter()
                .map(|c| Change {
                    path: self.repo_path(&c.path),
                    ..c.clone()
                })
                .collect();
        }
        self.write(&out, message, state)
    }

    /// Commits `out` (repository paths, stored ids) on `state`.
    fn write(&self, out: &[Change], message: &str, state: &RemoteState) -> Result<String> {
        let head = state.head.as_deref().context("empty repository")?;
        let tree = state.tree.as_deref().context("empty repository")?;
        let new_tree = self.gh.create_tree(&self.full, tree, out)?;
        if new_tree == tree {
            return Ok(head.to_string());
        }
        let commit = self
            .gh
            .create_commit(&self.full, message, &new_tree, head)?;
        self.gh.update_ref(&self.full, &self.branch, &commit)?;
        Ok(commit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encoding() {
        assert_eq!(enc_path("a b/c+d.txt"), "a%20b/c%2Bd.txt");
        assert_eq!(enc("é"), "%C3%A9");
    }

    #[test]
    fn manifest_entries_only_keep_the_id_of_their_version() {
        let read = |version: u32, entry: &str| {
            let text = format!(r#"{{"version":{version},"files":{{"a.txt":{{{entry}}}}}}}"#);
            read_manifest(text.as_bytes()).map_err(|e| format!("{e:#}"))
        };
        let (blob, plain) = (r#""size":1,"blobSha":"bb""#, "a".repeat(40));
        let v2 = read(2, &format!(r#"{blob},"id":"AAAA","plainSha":"{plain}""#)).unwrap();
        assert_eq!(v2.files["a.txt"].plain_sha, None);
        assert_eq!(v2.files["a.txt"].id.as_deref(), Some("AAAA"));
        let v1 = read(1, &format!(r#"{blob},"id":"AAAA","plainSha":"{plain}""#)).unwrap();
        assert_eq!(v1.files["a.txt"].plain_sha.as_ref(), Some(&plain));
        assert_eq!(v1.files["a.txt"].id, None);
        for (version, entry) in [
            (2, blob.to_string()),
            (2, format!(r#"{blob},"id":"""#)),
            (2, format!(r#"{blob},"plainSha":"{plain}""#)),
            (1, format!(r#"{blob},"id":"AAAA""#)),
            (1, format!(r#"{blob},"plainSha":"{}""#, "Z".repeat(40))),
        ] {
            let err = read(version, &entry).unwrap_err();
            assert!(err.contains("altered (a.txt)"), "{err}");
        }
    }

    #[test]
    fn a_later_manifest_version_is_named_whatever_its_entries() {
        for files in [r#"{"a.txt":{"sealed":"AAAA"}}"#, "[1]"] {
            let text = format!(r#"{{"version":3,"files":{files}}}"#);
            let err = read_manifest(text.as_bytes()).unwrap_err().to_string();
            assert!(err.contains("(version 3)"), "{err}");
            assert!(err.contains("update nubes"), "{err}");
        }
    }

    #[test]
    fn retries() {
        assert_eq!(
            retry_delay(403, 0, false, Some("3".into()), None, None),
            Some(Duration::from_secs(3))
        );
        assert_eq!(
            retry_delay(403, 0, false, Some("600".into()), None, None),
            None
        );
        assert_eq!(
            retry_delay(500, 0, true, None, None, None),
            Some(Duration::from_secs(1))
        );
        assert_eq!(retry_delay(500, 0, false, None, None, None), None);
        assert_eq!(retry_delay(422, 0, true, None, None, None), None);
        assert_eq!(retry_delay(429, 3, true, None, None, None), None);
    }
}
