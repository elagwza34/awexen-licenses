import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir } from 'node:fs/promises';

// Hostinger replaces public_html on every deployment. Keep verified binaries outside it.
async function stageInstallers(output: string) {
  const domain = '/domains/licenses.awexen.com/';
  const position = __dirname.indexOf(domain);
  const store = process.env.PMS_INSTALLER_STORE ||
    (position >= 0 ? path.join(__dirname.slice(0, position + domain.length), 'pms-installers') : undefined);
  if (!store) return;
  const files = (await readdir(store)).filter(name => /^PMS-ERP-Local-Setup-\d+\.\d+\.\d+\.exe$/.test(name));
  if (!files.length) throw new Error('No PMS installers in the release store');
  const downloads = path.join(output, 'downloads');
  await mkdir(downloads, { recursive: true });
  for (const name of files) {
    const source = path.join(store, name);
    if (!(await lstat(source)).isFile()) throw new Error('Invalid installer file');
    const expected = (await readFile(source + '.sha256', 'utf8')).trim().toLowerCase();
    const target = path.join(downloads, name);
    await copyFile(source, target);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(target)) hash.update(chunk);
    if (hash.digest('hex') !== expected) throw new Error('Installer checksum mismatch: ' + name);
  }
}

// https://vitejs.dev/config/
export default defineConfig({
  // The production origin routes /api/* through the API proxy. api.ts defaults
  // to /api/v1, so ordinary builds work without an environment override.
  plugins: [react(), {
    name: 'pms-release-downloads',
    apply: 'build',
    async writeBundle(options) {
      if (options.dir) await stageInstallers(options.dir);
    },
  }],
  resolve: {
    alias: { '@': path.resolve(__dirname, './src') },
  },
  server: {
    port: 5173,
    host: true,
    // The API runs on a different origin in development. Proxying keeps the
    // browser same-origin so the refresh-token cookie works without exceptions.
    proxy: {
      '/api': {
        target: process.env.VITE_API_PROXY ?? 'http://localhost:4000',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          vendor: ['react', 'react-dom', 'react-router-dom'],
          charts: ['recharts'],
          query: ['@tanstack/react-query'],
        },
      },
    },
  },
});
