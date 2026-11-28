/**
 * Deliberately empty.
 *
 * VS Code's test runner needs a `--extensionDevelopmentPath` to point at, and
 * that path must not be LocalHarness: pointing it at the extension's sources
 * would load the extension from disk and the whole point of this harness is
 * that the editor loads the INSTALLED VSIX. So it points here, at an extension
 * that activates nothing and contributes nothing.
 */

exports.activate = function activate() {};
exports.deactivate = function deactivate() {};
