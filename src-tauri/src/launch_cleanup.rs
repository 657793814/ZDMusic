//! macOS: 覆盖安装后清理 LaunchServices 里的幽灵注册。
//!
//! 打开 DMG 覆盖安装时，LaunchServices 会把 `/Volumes/卓动悦听/卓动悦听.app`
//! 一并注册。推出 DMG 后注册记录仍在，Launchpad 就多出一个点了跳到 /Volumes
//! 的假图标。build.sh 只能注销打包期的中间产物，管不到安装时的挂载，
//! 所以放到 App 启动阶段兜底。

#[cfg(target_os = "macos")]
pub fn cleanup_stale_registrations_if_needed() {
    use std::path::Path;
    use std::process::{Command, Stdio};
    use std::time::Duration;

    const LSREGISTER: &str = "/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister";
    const APP_NAME: &str = "卓动悦听";
    const MARKER: &str = ".launchpad-cleanup-done";

    fn quiet(cmd: &mut Command) -> bool {
        cmd.stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    fn unregister(paths: &[String]) {
        for p in paths {
            let mut cmd = Command::new(LSREGISTER);
            cmd.args(["-u", "-f", p.as_str()]);
            let _ = quiet(&mut cmd);
        }
    }

    let home = match std::env::var("HOME") {
        Ok(h) => h,
        Err(_) => return,
    };
    let marker = Path::new(&home).join(".zdmusic").join(MARKER);
    let installed = Path::new("/Applications").join(format!("{}.app", APP_NAME));

    // 只在 /Applications 副本比标记新（即刚覆盖安装）时做一次完整清理，
    // 避免每次启动都 killall Dock。
    let installed_mtime = match std::fs::metadata(&installed).and_then(|m| m.modified()) {
        Ok(t) => t,
        Err(_) => return, // 没装在 /Applications，不归我们管
    };
    if let Ok(marker_meta) = std::fs::metadata(&marker) {
        if marker_meta.modified().map(|t| t >= installed_mtime).unwrap_or(false) {
            return;
        }
    }

    // 1) 枚举当前挂载的 /Volumes/卓动悦听*/（含无序号和带空格序号的卷）
    let mut stale: Vec<String> = Vec::new();
    if let Ok(entries) = std::fs::read_dir("/Volumes") {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == APP_NAME || name.starts_with(&format!("{} ", APP_NAME)) {
                stale.push(format!("/Volumes/{}/{}.app", name, APP_NAME));
            }
        }
    }
    // 2) 卷已推出但注册残留：按已知序号兜底注销
    for n in 1..=8 {
        stale.push(format!("/Volumes/{} {}/{}.app", APP_NAME, n, APP_NAME));
    }
    // 3) 废纸篓里的旧副本（覆盖安装时被替换的原 app）
    stale.push(format!("{}/.Trash/{}.app", home, APP_NAME));

    unregister(&stale);

    // 卷还挂着就别重启 Dock：重启会重新扫描挂载卷，把刚注销的注册又加回来。
    let mounted = Command::new("mount")
        .output()
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .any(|line| line.contains("/Volumes/卓动悦听"))
        })
        .unwrap_or(false);
    if mounted {
        return; // 不写标记，下次启动（卷已推出）再试
    }

    // 重启 Dock 刷新 Launchpad；重启会重新扫描，稍等后再注销一次。
    let _ = quiet(Command::new("killall").arg("Dock"));
    std::thread::sleep(Duration::from_millis(1000));
    unregister(&stale);

    // 写标记，避免每次启动都重启 Dock。
    if let Some(parent) = marker.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(&marker, "");
}

#[cfg(not(target_os = "macos"))]
pub fn cleanup_stale_registrations_if_needed() {}
