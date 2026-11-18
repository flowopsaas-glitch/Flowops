// Copies the built driver-portal web app into ./www so Capacitor can bundle it.
//
// By default it reads ../driver-portal/dist (the layout on the FlowOps box:
//   ~/FlowOps-Logistics/driver-portal/dist  ->  ~/FlowOps-Logistics/driver-mobile/www
// Override with DRIVER_WEB_DIST=/abs/path/to/dist.
import { existsSync, rmSync, cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = resolve(packageRoot, process.env.DRIVER_WEB_DIST || '../driver-portal/dist');
const dest = resolve(packageRoot, 'www');

if (!existsSync(src)) {
  console.error(`\n[prepare-web] ✗ Source web build not found:\n    ${src}\n`);
  console.error('Point DRIVER_WEB_DIST at your built driver portal, e.g.:');
  console.error('    DRIVER_WEB_DIST=~/FlowOps-Logistics/driver-portal/dist npm run sync\n');
  process.exit(1);
}
if (!existsSync(join(src, 'index.html'))) {
  console.error(`[prepare-web] ✗ ${src} has no index.html — is it a built web app (run its build first)?`);
  process.exit(1);
}

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
cpSync(src, dest, { recursive: true });

// Neutralise the service worker inside the native shell. A SW is pointless in a
// packaged app (assets are already local) and can intercept navigation/caching
// in the webview. Replace any sw.js with a self-unregistering no-op.
const sw = join(dest, 'sw.js');
if (existsSync(sw)) {
  writeFileSync(
    sw,
    "self.addEventListener('install',()=>self.skipWaiting());\n" +
      "self.addEventListener('activate',(e)=>{self.registration.unregister();" +
      "e.waitUntil(self.clients.claim());});\n",
  );
  console.log('[prepare-web] • Neutralised service worker for native shell');
}

const count = readFileSync(join(dest, 'index.html'), 'utf8').length;

// Capacitor native webviews serve from capacitor://localhost or https://localhost,
// NOT the API host. Bundling the default relative "/api/v1" fails every network call
// on a device unless VITE_API_URL was baked in as an absolute https:// origin.
const assetsDir = join(dest, 'assets');
if (existsSync(assetsDir)) {
  const jsFiles = readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
  const combined = jsFiles.map((f) => readFileSync(join(assetsDir, f), 'utf8')).join('\n');
  const hasAbsoluteApi = /https?:\/\/[^"'\s]+\/api\/v1/i.test(combined);
  if (!hasAbsoluteApi && process.env.ALLOW_RELATIVE_API !== '1') {
    console.error('\n[prepare-web] ✗ Bundled JS does not contain an absolute VITE_API_URL (https://.../api/v1).');
    console.error('Native Capacitor builds cannot reach relative "/api/v1". Rebuild driver-portal with:');
    console.error('    VITE_API_URL=https://api.flowop.work/api/v1 npm --prefix ../driver-portal run build');
    console.error('Or pass ALLOW_RELATIVE_API=1 if intentionally testing locally.\n');
    process.exit(1);
  }
}

console.log(`[prepare-web] ✓ Copied ${src}\n             -> ${dest} (index.html ${count} bytes)`);
console.log('[prepare-web] Next: npx cap sync  (or it runs automatically via npm run sync)');
