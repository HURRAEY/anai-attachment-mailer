import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'electron-vite';
import { loadCompanyConfiguration } from './src/main/company-configuration';

export default defineConfig(({ mode }) => {
    const env = loadEnv(mode, process.cwd(), 'ANAI_MAIL_');
    const companyConfiguration = loadCompanyConfiguration({ env, required: mode === 'company' });

    return {
        main: {
            define: { __ANAI_COMPANY_CONFIGURATION__: JSON.stringify(companyConfiguration) },
            build: { rollupOptions: { input: resolve('src/main/index.ts'), external: ['node:sqlite'] } },
        },
        preload: {
            build: { rollupOptions: { input: resolve('src/preload.ts'), output: { format: 'cjs', entryFileNames: 'index.cjs' } } },
        },
        renderer: {
            root: 'src/renderer',
            plugins: [react()],
            server: { hmr: false },
            build: { rollupOptions: { input: resolve('src/renderer/index.html') } },
        },
    };
});
