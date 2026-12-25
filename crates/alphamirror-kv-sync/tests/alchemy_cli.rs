#![cfg(unix)]

use anyhow::Result;
use serde_json::{Value, json};
use std::{fs, os::unix::fs::PermissionsExt, process::Command, time::SystemTime};

#[test]
fn pull_then_push_with_local_wrangler() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let cache = root.join("cache");
    // The child sees only this test double on PATH, even if Wrangler is installed.
    let npx = root.join("npx");
    fs::write(
        &npx,
        r#"#!/bin/sh
set -eu
case "$1 $2 $3 $4" in
  "wrangler kv key list")
    case "$*" in
      *block-ts:v1:*) /bin/cat list.json ;;
      *) echo '[]' ;;
    esac ;;
  "wrangler kv bulk get")
    /bin/cat "$5" >> requests
    echo >> requests
    /bin/cat values.json ;;
  "wrangler kv bulk put") /bin/cat "$5" > pushed ;;
  *) exit 1 ;;
esac
"#,
    )?;
    fs::set_permissions(&npx, fs::Permissions::from_mode(0o755))?;
    let keys: Vec<_> = (0..102).map(|i| format!("block-ts:v1:{i}")).collect();
    let mut rows = vec![json!({"name":"block-ts:v1:../bad"})];
    let mut values = json!({});
    for key in &keys {
        rows.push(json!({"name":key}));
        values[key] = json!({"value":"cached"});
    }
    fs::write(root.join("list.json"), serde_json::to_vec(&rows)?)?;
    fs::write(root.join("values.json"), serde_json::to_vec(&values)?)?;
    let run = |args: &[&str]| -> Result<()> {
        let output = Command::new(env!("CARGO_BIN_EXE_alphamirror-kv-sync"))
            .env_clear()
            .env("PATH", root)
            .env("DESK_KV_DIR", &cache)
            .env("ALCHEMY_CACHE_SYNC_MAX_KEYS", "101")
            .current_dir(root)
            .arg("alchemy-cache")
            .args(args)
            .output()?;
        assert!(output.status.success(), "{output:?}");
        assert!(output.stderr.is_empty(), "{output:?}");
        Ok(())
    };
    run(&["pull", "--dry-run"])?;
    assert!(!cache.exists());
    run(&["pull"])?;
    let requests = fs::read_to_string(root.join("requests"))?;
    let batches: Vec<Vec<String>> = requests
        .lines()
        .map(serde_json::from_str)
        .collect::<Result<_, _>>()?;
    assert_eq!(batches, [&keys[..100], &keys[100..101]]);
    assert!(cache.join(".alchemy-cache-pull-marker").is_file());
    assert!(!cache.join(&keys[101]).exists());
    for key in &keys[..101] {
        let file = cache.join(key);
        assert_eq!(fs::read_to_string(&file)?, "cached");
        // Force strictly older mtimes even on a coarse filesystem.
        fs::File::open(file)?.set_modified(SystemTime::UNIX_EPOCH)?;
    }
    fs::write(cache.join(&keys[0]), "changed")?;
    run(&["push", "--dry-run"])?;
    assert!(!root.join("pushed").exists());
    run(&["push"])?;
    let pushed: Value = serde_json::from_slice(&fs::read(root.join("pushed"))?)?;
    assert_eq!(
        pushed,
        json!([{"key":keys[0],"value":"changed","expiration_ttl":15552000}])
    );
    Ok(())
}
