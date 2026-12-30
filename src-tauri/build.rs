fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").ok();
    if target_os.as_deref() == Some("ios") {
        println!("cargo:rerun-if-changed=src/ios_status_bar.m");
        println!("cargo:rerun-if-changed=src/ios_bold_text.m");
        println!("cargo:rerun-if-changed=src/ios_duo_fold.m");
        println!("cargo:rerun-if-changed=src/ios_file_open.m");
        println!("cargo:rerun-if-changed=src/ios_media_session.m");
        println!("cargo:rerun-if-changed=src/ios_native_player.m");
        println!("cargo:rerun-if-changed=src/ios_mpv_player.m");
        println!("cargo:rerun-if-changed=src/ios_browser_fetch.m");
        cc::Build::new()
            .file("src/ios_status_bar.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_status_bar");
        cc::Build::new()
            .file("src/ios_bold_text.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_bold_text");
        cc::Build::new()
            .file("src/ios_duo_fold.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_duo_fold");
        cc::Build::new()
            .file("src/ios_file_open.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_file_open");
        cc::Build::new()
            .file("src/ios_media_session.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_media_session");
        let native_player_src = if std::env::var_os("CARGO_FEATURE_IOS_MPV").is_some() {
            "src/ios_mpv_player.m"
        } else {
            "src/ios_native_player.m"
        };
        cc::Build::new()
            .file(native_player_src)
            .flag("-fobjc-arc")
            .compile("hghubx_ios_native_player");
        cc::Build::new()
            .file("src/ios_browser_fetch.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_browser_fetch");
        println!("cargo:rustc-link-lib=framework=AVFoundation");
        println!("cargo:rustc-link-lib=framework=AVFAudio");
        println!("cargo:rustc-link-lib=framework=AVKit");
        println!("cargo:rustc-link-lib=framework=CoreMedia");
        println!("cargo:rustc-link-lib=framework=MediaPlayer");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
        println!("cargo:rustc-link-lib=framework=WebKit");
        if std::env::var_os("CARGO_FEATURE_IOS_MPV").is_some() {
            println!("cargo:rerun-if-env-changed=HGHUBX_IOS_MPVKIT_DIR");
            if let Ok(mpv_dir) = std::env::var("HGHUBX_IOS_MPVKIT_DIR") {
                if !mpv_dir.trim().is_empty() {
                    println!("cargo:rustc-link-search=framework={mpv_dir}");
                    println!("cargo:rustc-link-lib=framework=Libmpv");
                }
            }
            // Cargo builds both staticlib and cdylib on iOS; Xcode links staticlib against
            // the LGPL MPVKit Swift Package product where every mpv_* symbol is resolved strictly.
            println!("cargo:rustc-cdylib-link-arg=-Wl,-undefined,dynamic_lookup");
        }
    } else if target_os.as_deref() == Some("macos") {
        println!("cargo:rerun-if-changed=src/macos_browser_fetch.m");
        cc::Build::new()
            .file("src/macos_browser_fetch.m")
            .flag("-fobjc-arc")
            .compile("hghubx_macos_browser_fetch");
        println!("cargo:rustc-link-lib=framework=WebKit");
        println!("cargo:rustc-link-lib=framework=AppKit");
    }
    tauri_build::build()
}
