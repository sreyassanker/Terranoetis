#!/usr/bin/env node
/**
 * Cross-platform desktop packaging script (macOS · Windows · Linux)
 *
 * macOS flow: bundle the .app, run post-bundle (embed the server + models),
 * ad-hoc sign the bundle, then pack a DMG. There is no Apple Developer ID on
 * this machine, so ad-hoc is the strongest signature available; users still
 * pass Gatekeeper the first time with right-click → Open.
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const platform = process.platform;
let targetBundle = 'app';

if (platform === 'win32') {
  targetBundle = 'nsis';
} else if (platform === 'linux') {
  targetBundle = 'deb';
} else {
  targetBundle = 'app';
}

const root = path.resolve(import.meta.dirname, '..');
const appPath = path.join(root, 'src-tauri/target/release/bundle/macos/Terranoetis.app');
const dmgDir = path.join(root, 'src-tauri/target/release/bundle/dmg');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const dmgPath = path.join(dmgDir, `Terranoetis_${version}_aarch64.dmg`);

console.log(`[build-desktop] 🖥️ Building desktop package for ${platform} (bundle: ${targetBundle})...`);

try {
  execSync('npm run build:all', { stdio: 'inherit' });
  execSync(`npx tauri build --bundles ${targetBundle} --no-sign`, { stdio: 'inherit' });
  execSync('node scripts/post-bundle.mjs', { stdio: 'inherit' });

  if (platform === 'darwin' && fs.existsSync(appPath)) {
    // Ad-hoc sign so the app launches on Apple Silicon. A Developer ID
    // signature replaces this as soon as an identity is in the keychain.
    try {
      execSync(`codesign --force --deep --sign - "${appPath}"`, { stdio: 'inherit' });
      execSync(`codesign --verify --deep --strict "${appPath}"`, { stdio: 'inherit' });
      console.log('[build-desktop] 🔏 Ad-hoc signed the app bundle.');
    } catch {
      console.warn('[build-desktop] ⚠️ Ad-hoc signing failed; the app still runs after right-click → Open.');
    }

    fs.mkdirSync(dmgDir, { recursive: true });
    try {
      fs.rmSync(dmgPath, { force: true });
      execSync(
        `hdiutil create -volname 'Terranoetis' -srcfolder "${appPath}" -ov -format UDZO "${dmgPath}"`,
        { stdio: 'inherit' },
      );
      console.log(`[build-desktop] 💿 DMG: ${dmgPath}`);
    } catch (err) {
      console.warn('[build-desktop] ⚠️ DMG creation failed:', err instanceof Error ? err.message : err);
    }
  }

  console.log(`[build-desktop] ✅ Desktop build complete for ${platform}.\n`);
} catch (err) {
  console.error('[build-desktop] ❌ Build failed:', err);
  process.exit(1);
}
