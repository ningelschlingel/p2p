import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const source = (name: string, entry = 'index') => fileURLToPath(new URL(`./packages/${name}/src/${entry}.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    // Tests run against the sources, so they need no build first.
    alias: {
      '@ningelschlingel/p2p-session/testing': source('p2p-session', 'testing/index'),
      '@ningelschlingel/p2p-session': source('p2p-session'),
      '@ningelschlingel/p2p-chat': source('p2p-chat'),
      '@ningelschlingel/p2p-audio-video': source('p2p-audio-video'),
      '@ningelschlingel/p2p-transfer': source('p2p-transfer'),
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
  },
});
