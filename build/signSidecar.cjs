// electron-builder `afterPack` hook — code-sign the Meeting Recorder sidecar.
//
// WHY: electron-builder signs the .app bundle (and the Electron framework), but a
// standalone Mach-O we ship via `extraResources` (tools/meeting/MeetingCapture)
// is NOT signed by that pass. For a hardened-runtime, notarized build the notary
// REJECTS any unsigned/adhoc-signed executable inside the app — so we must sign
// the sidecar ourselves, with hardened runtime + its own entitlements, BEFORE
// notarization (afterPack runs before afterSign, where notarize.cjs submits).
//
// Best-effort + contributor-friendly: if no "Developer ID Application" identity
// is available (contributors without an Apple cert), we log and skip so the
// unsigned dev build still works — mirroring the signing posture in the yml.
//
// Identity resolution (in order):
//   1. CSC_NAME / MD_SIGN_IDENTITY env (explicit override)
//   2. the first "Developer ID Application" identity in the login keychain
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

/** Find a Developer ID Application identity, or null if none is available. */
function resolveIdentity() {
  const explicit = process.env.MD_SIGN_IDENTITY || process.env.CSC_NAME;
  if (explicit) return explicit;
  try {
    const out = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' });
    // Lines look like: `  1) ABC123… "Developer ID Application: Name (TEAMID)"`
    const m = out.split('\n').find((l) => l.includes('Developer ID Application'));
    if (!m) return null;
    const q = m.match(/"([^"]+)"/);
    return q ? q[1] : null;
  } catch {
    return null;
  }
}

exports.default = async function signSidecar(context) {
  const { electronPlatformName, appOutDir } = context;
  if (electronPlatformName !== 'darwin') return; // macOS-only sidecar

  const appName = context.packager.appInfo.productFilename;
  const sidecar = path.join(appOutDir, `${appName}.app`, 'Contents', 'Resources', 'MeetingCapture');
  if (!fs.existsSync(sidecar)) {
    // Not fatal: the sidecar is only present on macOS builds where build:sidecar ran.
    console.log('[sign-sidecar] no MeetingCapture in the packaged app — skipping (built on non-mac?).');
    return;
  }

  const identity = resolveIdentity();
  if (!identity) {
    console.log('[sign-sidecar] no "Developer ID Application" identity found — leaving the sidecar unsigned (dev build).');
    return;
  }

  const entitlements = path.join(__dirname, 'entitlements.sidecar.plist');
  const args = [
    '--force',
    '--sign', identity,
    '--options', 'runtime',            // hardened runtime (required for notarization)
    '--timestamp',                     // secure timestamp (required for notarization)
    '--entitlements', entitlements,
    sidecar
  ];
  try {
    console.log(`[sign-sidecar] signing MeetingCapture with "${identity}" (hardened runtime)…`);
    execFileSync('codesign', args, { stdio: 'inherit' });
    // Verify the signature is valid + hardened before we hand off to notarize.
    execFileSync('codesign', ['--verify', '--strict', '--verbose=2', sidecar], { stdio: 'inherit' });
    console.log('[sign-sidecar] MeetingCapture signed + verified.');
  } catch (err) {
    // A failure here WOULD sink notarization, so surface it loudly. We still don't
    // throw (keeps parity with the best-effort posture), but the notarize step will
    // report the unsigned-binary rejection clearly if creds are present.
    console.warn('[sign-sidecar] ⚠️  failed to sign MeetingCapture — notarization will reject it if attempted.');
    console.warn(`[sign-sidecar] codesign said:\n${err && err.message ? err.message : err}`);
  }
};
