.PHONY: check test-rust test-web test-tv test-smoke i18n docs budget release-check purity workflows \
	android-apk android-env android-build android-install android-print-env

# --- Android standard APK (local debug; CI parity without ANDROID_KEY_* secrets) ---
# One-shot:  make android-apk
# Env only:  make android-env
# Build only (needs .android-env.mk from android-env):  make android-build
# Install:   make android-install  (one ready device: auto; multiple: prompt)
# Host: macOS or Linux; set ANDROID_SDK_ROOT if SDK is not in the default path.
# Variables: ANDROID_ABI (default aarch64), ANDROID_PROXY (default http://127.0.0.1:7890),
#   ANDROID_USE_PROXY (auto|1|0), ANDROID_SDK_ROOT, ANDROID_SERIAL, PNPM (defaults to pnpm).
# Output: artifacts/HGhubX_<version>_<abi>-debug.apk
# Default PNPM is PATH `pnpm`. Corepack/pnpm 12 may set npm_execpath to a
# binary named pnpm-native; android-build puts a PATH shim in .android-bin.

ANDROID_ABI ?= aarch64
ANDROID_PROXY ?= http://127.0.0.1:7890
ANDROID_USE_PROXY ?= auto
PNPM ?= pnpm

-include .android-env.mk

# The verification of record is GitHub Actions. These targets are the same
# commands CI runs, so a local run (when requested) and CI cannot drift.
check: test-rust test-web i18n docs budget release-check purity workflows

test-rust:
	@if ! files="$$(cargo fmt --manifest-path src-tauri/Cargo.toml -- --check -l)"; then \
		count="$$(printf '%s\n' "$$files" | sed '/^$$/d' | wc -l | tr -d ' ')"; \
		echo "fmt(advisory): $$count Rust files differ from default rustfmt"; \
	fi
	cargo check --manifest-path src-tauri/Cargo.toml --all-targets
	cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets
	cargo test --manifest-path src-tauri/Cargo.toml --lib

test-web:
	pnpm exec tsc -p sdk/source-plugin/v1/tsconfig.json
	pnpm build

test-tv:
	node scripts/check-version-sync.mjs --target tv
	VITE_APP_EDITION=tv pnpm build

test-smoke:
	pnpm test:smoke

budget:
	node scripts/check-size-budgets.mjs

i18n:
	node scripts/check-i18n.mjs

docs:
	node scripts/check-doc-links.mjs

release-check:
	node scripts/check-version-sync.mjs

purity:
	node scripts/check-shell-purity.mjs

workflows:
	node scripts/check-apple-workflows.mjs

android-apk:
	$(MAKE) android-env
	$(MAKE) android-build

android-env:
	@ANDROID_USE_PROXY="$(ANDROID_USE_PROXY)" ANDROID_PROXY="$(ANDROID_PROXY)" ANDROID_ABI="$(ANDROID_ABI)" \
		ANDROID_SDK_ROOT="$(ANDROID_SDK_ROOT)" PNPM="$(PNPM)" \
		HGHUBX_ANDROID_ENV_MK="$(CURDIR)/.android-env.mk" \
		bash scripts/setup-android-host.sh

android-build:
	@if [ ! -f "$(CURDIR)/.android-env.mk" ]; then \
		echo "Missing .android-env.mk — run: make android-env"; exit 1; \
	fi
	@mkdir -p "$(CURDIR)/.android-bin"
	@printf '%s\n' '#!/bin/sh' 'exec pnpm "$$@"' > "$(CURDIR)/.android-bin/pnpm-native"
	@chmod +x "$(CURDIR)/.android-bin/pnpm-native"
	@if [ ! -d src-tauri/gen/android ]; then \
		PATH="$(CURDIR)/.android-bin:$$PATH" HGHUBX_SKIP_TYPECHECK=1 $(PNPM) tauri android init --ci; \
	fi
	@# Generated BuildTask.kt keeps the package manager detected at android init.
	@# This tree still has executable "pnpm-native", which Gradle cannot start unless it is on PATH.
	@find src-tauri/gen/android/buildSrc -name BuildTask.kt -exec \
		perl -pi -e 's/val executable = """[^"]+"""/val executable = """pnpm"""/' {} +
	@PATH="$(CURDIR)/.android-bin:$$PATH" HGHUBX_SKIP_TYPECHECK=1 $(PNPM) tauri android build --debug --apk --split-per-abi --target "$(ANDROID_ABI)"
	@set -euo pipefail; \
	VERSION="$$(node -p "require('./package.json').version")"; \
	mkdir -p artifacts; \
	found=0; \
	for f in $$(find src-tauri/gen/android/app/build/outputs/apk -name '*-debug.apk' 2>/dev/null); do \
		abi="$$(basename "$$(dirname "$$(dirname "$$f")")")"; \
		out="artifacts/HGhubX_$${VERSION}_$${abi}-debug.apk"; \
		cp "$$f" "$$out"; \
		found=$$((found+1)); \
	done; \
	if [ "$$found" -eq 0 ]; then echo "No debug APK under src-tauri/gen/android/app/build/outputs/apk"; exit 1; fi; \
	ls -lh artifacts/*.apk

android-install:
	@bash scripts/install-android-apk.sh

android-print-env:
	@bash -c 'set -euo pipefail; \
		sdk="$${ANDROID_SDK_ROOT:-$${ANDROID_HOME:-}}"; \
		if [ -z "$$sdk" ]; then \
			case "$$(uname -s)" in Darwin) sdk="$$HOME/Library/Android/sdk" ;; *) sdk="$$HOME/Android/Sdk" ;; esac; \
		fi; \
		echo "ANDROID_HOME=$$sdk"; \
		[ -d "$$sdk/ndk/28.2.13676358" ] && echo "NDK=$$sdk/ndk/28.2.13676358" || echo "NDK=(missing 28.2.13676358)"; \
		command -v java >/dev/null && java -version 2>&1 | head -1 || echo "java=missing"; \
		command -v rustup >/dev/null && rustup show active-toolchain || echo "rustup=missing"'
