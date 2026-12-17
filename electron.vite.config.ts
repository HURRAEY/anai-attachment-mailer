import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'electron-vite';
import { loadCompanyConfiguration, loadGoogleConfiguration } from './src/main/company-configuration';

export default defineConfig(({ mode }) => {
    const env = loadEnv(mode, process.cwd(), 'MAIL_');
    const googleConfiguration = loadGoogleConfiguration(env);
    // 배포용 빌드는 Microsoft 또는 Google 로그인 설정이 하나는 있어야 한다.
    const companyConfiguration = loadCompanyConfiguration({ env, required: mode === 'company' && !googleConfiguration });

    return {
        main: {
            define: {
                __MAILER_CONFIGURATION__: JSON.stringify(companyConfiguration),
                __GOOGLE_CONFIGURATION__: JSON.stringify(googleConfiguration),
            },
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
