import { defineConfig } from '@playwright/test';

export default defineConfig({
    testDir: './tests',
    testMatch: '**/*.spec.ts',
    use: {
        baseURL: 'http://127.0.0.1:4177',
        channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
        headless: true,
        viewport: { width: 1280, height: 900 },
        screenshot: 'only-on-failure',
    },
    webServer: {
        command: 'pnpm exec vite preview --outDir out/renderer --host 127.0.0.1 --port 4177 --strictPort',
        url: 'http://127.0.0.1:4177',
        reuseExistingServer: false,
    },
});
