import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// Stamps the copied service worker with a hash of the built page. The worker
// keys its cache on that value, so a deploy drops the previous cache instead of
// serving a stale shell. The page itself stays a single self-contained file;
// the manifest, icons and worker are optional extras next to it.
function serviceWorkerVersion() {
  return {
    name: 'service-worker-version',
    apply: 'build',
    async closeBundle() {
      const dist = resolve(import.meta.dirname, 'dist');
      const hash = createHash('sha256');
      for (const path of ['index.html', 'manifest.webmanifest', 'favicon.ico',
        'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png']) {
        hash.update(path).update(await readFile(resolve(dist, path)));
      }
      const version = hash.digest('hex').slice(0, 12);
      const workerPath = resolve(dist, 'sw.js');
      const worker = await readFile(workerPath, 'utf8');
      if (!worker.includes('__BUILD_VERSION__')) throw new Error('sw.js lost its version placeholder');
      await writeFile(workerPath, worker.replace('__BUILD_VERSION__', version));
    },
  };
}

export default defineConfig({
  plugins: [tailwindcss(), viteSingleFile(), serviceWorkerVersion()],
  assetsInclude: ['**/*.wasm'],
  optimizeDeps: { exclude: ['@bokuweb/zstd-wasm'] },
  build: { target: 'es2020', assetsInlineLimit: 1000000 },
});
