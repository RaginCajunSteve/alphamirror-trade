use std::process::Command;

#[test]
fn dry_run_leaves_cache_untouched() -> std::io::Result<()> {
    let temp = tempfile::tempdir()?;
    let cache = temp.path().join("cache");
    for mode in ["pull", "push"] {
        let output = Command::new(env!("CARGO_BIN_EXE_alphamirror-kv-sync"))
            .args(["alchemy-cache", mode, "--dry-run"])
            .env("DESK_KV_DIR", &cache)
            .env("PATH", temp.path())
            .output()?;
        assert!(output.status.success());
        assert!(String::from_utf8_lossy(&output.stdout).contains("dry-run"));
        assert!(!cache.exists());
    }
    Ok(())
}
