#!/bin/sh
set -eu

repository="carumine/localharness"
version="${LOCALHARNESS_VERSION:-latest}"
install_dir="${LOCALHARNESS_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/localharness}"
bin_dir="${LOCALHARNESS_BIN_DIR:-$HOME/.local/bin}"
modify_path=1
with_vscode=0
all=0
dry_run=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version) version="${2:?--version requires a value}"; shift 2 ;;
    --install-dir) install_dir="${2:?--install-dir requires a directory}"; shift 2 ;;
    --bin-dir) bin_dir="${2:?--bin-dir requires a directory}"; shift 2 ;;
    --no-path) modify_path=0; shift ;;
    --all) all=1; with_vscode=1; shift ;;
    --with-vscode) with_vscode=1; shift ;;
    --dry-run) dry_run=1; shift ;;
    --help|-h)
      printf '%s\n' "Usage: install-localharness.sh [--version 0.1.0] [--install-dir DIR] [--bin-dir DIR]"
      printf '%s\n' "                          [--no-path] [--all] [--with-vscode] [--dry-run]"
      printf '%s\n' "--all installs the CLI and the VS Code extension in one pass."
      exit 0
      ;;
    *) printf 'Unknown option: %s\n' "$1" >&2; exit 2 ;;
  esac
done

case "$(uname -m)" in
  x86_64|amd64) ;;
  *) printf '%s\n' "This release currently supports Linux x64 only." >&2; exit 1 ;;
esac

asset="localharness-linux-x64.tar.gz"
if [ "$version" = "latest" ]; then
  release_base="https://github.com/$repository/releases/latest/download"
else
  case "$version" in v*) tag="$version" ;; *) tag="v$version" ;; esac
  release_base="https://github.com/$repository/releases/download/$tag"
fi

# Without a published release every download below is a bare 404. Ask the
# GitHub API first so the user gets a clear answer and the way out. Any other
# answer (rate limit, no network, proxy) is not conclusive: the downloads run
# and report their own error.
api_base="${LOCALHARNESS_RELEASE_API:-https://api.github.com}"
if [ "$version" = "latest" ]; then
  release_api="$api_base/repos/$repository/releases/latest"
else
  release_api="$api_base/repos/$repository/releases/tags/$tag"
fi
release_status() {
  if command -v curl >/dev/null 2>&1; then
    curl --silent --location --output /dev/null --write-out '%{http_code}' "$1" 2>/dev/null || true
  elif command -v wget >/dev/null 2>&1; then
    wget -q -S --spider "$1" 2>&1 | awk '/^ *HTTP\//{ code = $2 } END { print code }' || true
  fi
}
if [ "$(release_status "$release_api")" = "404" ]; then
  if [ "$version" = "latest" ]; then
    printf 'No LocalHarness release has been published yet at https://github.com/%s/releases.\n' "$repository" >&2
  else
    printf 'No LocalHarness release %s has been published at https://github.com/%s/releases.\n' "$tag" "$repository" >&2
  fi
  printf '%s\n' "Install from source instead (Node.js 24 and npm):" \
    "  git clone https://github.com/$repository && cd localharness" \
    "  npm ci" \
    "  npm run install:all" >&2
  exit 1
fi

temporary_root="$(mktemp -d "${TMPDIR:-/tmp}/localharness-install.XXXXXX")"
staging="${install_dir}.installing.$$"
previous="${install_dir}.previous.$$"
cleanup() {
  rm -rf -- "$temporary_root" "$staging"
}
trap cleanup EXIT HUP INT TERM

download() {
  if command -v curl >/dev/null 2>&1; then
    curl --fail --location --silent --show-error "$1" --output "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -q "$1" -O "$2"
  else
    printf '%s\n' "Install curl or wget to download LocalHarness." >&2
    exit 1
  fi
}

verify_checksum() {
  expected="$(awk -v name="$2" '$2 == name || $2 == "*" name { print tolower($1); exit }' "$checksums")"
  [ -n "$expected" ] || { printf 'SHA256SUMS does not contain %s.\n' "$2" >&2; exit 1; }
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$1" | awk '{ print tolower($1) }')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$1" | awk '{ print tolower($1) }')"
  else
    printf '%s\n' "A SHA-256 utility (sha256sum or shasum) is required." >&2
    exit 1
  fi
  [ "$expected" = "$actual" ] || { printf 'Checksum mismatch for %s.\n' "$2" >&2; exit 1; }
}

# The VSIX carries the release version in its file name, so it is discovered
# through SHA256SUMS: that file is published under a stable name and lists the
# exact assets of this release, so "latest" needs no version guessing.
find_release_asset() {
  awk '{ sub(/^\*/, "", $2); print $2 }' "$checksums" | while read -r name; do
    case "$name" in $1) printf '%s\n' "$name"; break ;; esac
  done | head -n 1
}

install_vscode_extension() {
  vsix_asset="$(find_release_asset 'localharness-vscode-*.vsix')"
  [ -n "$vsix_asset" ] || {
    printf '%s\n' "SHA256SUMS does not list a VS Code extension package." >&2
    exit 1
  }
  vsix="$temporary_root/$vsix_asset"
  download "$release_base/$vsix_asset" "$vsix"
  verify_checksum "$vsix" "$vsix_asset"

  code_cli="$(command -v code || true)"
  if [ -z "$code_cli" ]; then
    cp "$vsix" "$install_dir/$vsix_asset"
    printf 'The VS Code CLI (code) was not found. The package was left at %s\n' "$install_dir/$vsix_asset" >&2
    printf '%s\n' "In VS Code choose Extensions > ... > Install from VSIX." >&2
    exit 1
  fi
  "$code_cli" --install-extension "$vsix" --force
  # The postcondition is the extension being listed, not the command exiting 0.
  listed="$("$code_cli" --list-extensions --show-versions | grep -i '^localharness\.localharness-vscode@' | head -n 1)"
  [ -n "$listed" ] || {
    printf '%s\n' "localharness.localharness-vscode is not listed by 'code --list-extensions'; the installation is not verified." >&2
    exit 1
  }
  printf 'VS Code extension installed: %s\n' "$listed"
}

archive="$temporary_root/$asset"
checksums="$temporary_root/SHA256SUMS"
package="$temporary_root/package"
launcher="$bin_dir/localharness"
download "$release_base/SHA256SUMS" "$checksums"

if [ "$dry_run" -eq 1 ]; then
  printf '%s\n' "install-localharness.sh dry run"
  printf '  release : %s\n' "$release_base"
  printf '  cli     : %s -> %s\n' "$asset" "$install_dir"
  if [ "$with_vscode" -eq 1 ]; then
    printf '  vscode  : %s -> localharness.localharness-vscode\n' "$(find_release_asset 'localharness-vscode-*.vsix')"
  fi
  if [ "$all" -eq 1 ]; then
    printf '%s\n' "  desktop : unsupported (the desktop app is packaged for Windows only)"
  fi
  printf '%s\n' "Only SHA256SUMS was downloaded; nothing was installed."
  exit 0
fi

mkdir -p "$package" "$(dirname "$install_dir")" "$bin_dir"
if [ -e "$launcher" ] && ! grep -q "Installed by LocalHarness CLI" "$launcher"; then
  printf 'Refusing to replace non-LocalHarness command: %s\n' "$launcher" >&2
  exit 1
fi

download "$release_base/$asset" "$archive"
verify_checksum "$archive" "$asset"

tar -xzf "$archive" -C "$package"
[ -f "$package/localharness" ] || { printf '%s\n' "The package does not contain localharness." >&2; exit 1; }
[ -f "$package/syntax-wasm/web-tree-sitter.wasm" ] || { printf '%s\n' "The package does not contain the Tree-sitter runtime." >&2; exit 1; }

mkdir -p "$staging"
cp -R "$package/." "$staging/"
chmod 755 "$staging/localharness"
moved_previous=0
if [ -e "$install_dir" ]; then
  mv "$install_dir" "$previous"
  moved_previous=1
fi
if ! mv "$staging" "$install_dir"; then
  if [ "$moved_previous" -eq 1 ] && [ ! -e "$install_dir" ]; then mv "$previous" "$install_dir"; fi
  exit 1
fi
if [ "$moved_previous" -eq 1 ]; then rm -rf -- "$previous"; fi

launcher_tmp="$bin_dir/.localharness-launcher.$$"
printf '%s\n' '#!/bin/sh' '# Installed by LocalHarness CLI.' "exec '$install_dir/localharness' \"\$@\"" > "$launcher_tmp"
chmod 755 "$launcher_tmp"
mv -f "$launcher_tmp" "$launcher"

if [ "$modify_path" -eq 1 ]; then
  case ":$PATH:" in
    *:"$bin_dir":*) ;;
    *)
      case "${SHELL:-}" in
        */bash) profile="$HOME/.bashrc" ;;
        */zsh) profile="$HOME/.zshrc" ;;
        *) profile="$HOME/.profile" ;;
      esac
      if ! grep -q "# >>> LocalHarness CLI >>>" "$profile" 2>/dev/null; then
        {
          printf '\n%s\n' '# >>> LocalHarness CLI >>>'
          printf 'case ":$PATH:" in *:"%s":*) ;; *) PATH="%s:$PATH"; export PATH ;; esac\n' "$bin_dir" "$bin_dir"
          printf '%s\n' '# <<< LocalHarness CLI <<<'
        } >> "$profile"
        printf 'PATH added in %s. Open a new terminal.\n' "$profile"
      fi
      ;;
  esac
fi

printf 'LocalHarness installed in %s\n' "$install_dir"
if [ "$all" -eq 1 ]; then
  printf '%s\n' "The desktop app is packaged for Windows only; it was not installed here."
fi
if [ "$with_vscode" -eq 1 ]; then
  install_vscode_extension
fi
printf '%s\n' "From any project directory run: localharness --profile local"
