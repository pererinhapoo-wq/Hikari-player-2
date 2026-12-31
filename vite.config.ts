import tailwindcss from '@tailwindcss/vite';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import react from '@vitejs/plugin-react';
import { nitro } from 'nitro/vite';
import path from 'path';
import { defineConfig } from 'vite';

export default defineConfig(({ command }) => {
  if (command === 'build' && process.env.NODE_ENV === 'development') {
    process.env.NODE_ENV = 'production';
  }

  return {
    plugins: [
      tailwindcss(),
      tanstackStart(),
      nitro({
        preset: 'cloudflare_module',
        compatibilityDate: '2025-07-15',
        inlineDynamicImports: true,
        routeRules: {
          '/assets/**': {
            headers: {
              'x-content-type-options': 'nosniff',
            },
          },
          '/img/**': {
            headers: {
              'cache-control': 'public, max-age=86400',
              'x-content-type-options': 'nosniff',
            },
          },
        },
      }),
      react(),
    ],
    // Cloudflare Workers provides this runtime-only module; it must remain external
    // instead of being resolved by Vite/Rolldown during the Node-side SSR build.
    build: {
      rolldownOptions: {
        external: ['cloudflare:workers'],
      },
    },
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, 'src'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
