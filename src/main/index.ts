import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { extname, basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import { z } from 'zod';
import { configSchema, confirmSchema, draftSchema } from '../shared/contracts';
import type { ApprovalGuide, Batch, Configuration, GoogleConfiguration, Provider, SignInResult } from '../shared/contracts';
import { AccountHub } from './accounts';
import { BatchRunner } from './batch-runner';
import { BatchStore } from './batch-store';
import { findBouncedAddresses } from './bounces';
import { submitToGmail } from './gmail';
import { GoogleAccount } from './google-account';
import { FileCatalog } from './files';
import { submitToGraph } from './graph';
import { ApprovalRequiredError, InputError } from './input-error';
import { MicrosoftAccount } from './microsoft-account';
import { reviewMail } from './review';
import type { ApprovedBatch } from './review';
import { importRecipients, saveWorkbookTemplate } from './workbook';

declare const __MAILER_CONFIGURATION__: Configuration | null;
declare const __GOOGLE_CONFIGURATION__: GoogleConfiguration | null;

const directory = dirname(fileURLToPath(import.meta.url));
const deliveryCheckDelays = [30_000, 120_000, 300_000, 600_000];
const openableExtensions = new Set(['.pdf', '.txt', '.csv', '.docx', '.xlsx', '.pptx', '.jpg', '.jpeg', '.png']);
let window: BrowserWindow | null = null;
let closeReady = false;
let closing = false;

function createWindow(): void {
    window = new BrowserWindow({
        width: 1330,
        height: 900,
        minWidth: 940,
        minHeight: 690,
        backgroundColor: '#f4f7f5',
        title: '첨부 메일 발송기',
        webPreferences: {
            preload: join(directory, '../preload/index.cjs'),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
        },
    });

    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    window.on('closed', () => { window = null; });

    const devUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined;
    if (devUrl) void window.loadURL(devUrl);
    else void window.loadFile(join(directory, '../renderer/index.html'));
}

function register<T, R>({ channel, schema, action }: {
    channel: string;
    schema: z.ZodType<T>;
    action: (input: T) => Promise<R> | R;
}): void {
    ipcMain.handle('mail:' + channel, async (event, input: unknown) => {
        if (event.sender !== window?.webContents || !event.senderFrame || event.senderFrame.parent) {
            throw new Error('허용되지 않은 요청입니다.');
        }

        const parsed = schema.safeParse(input);
        if (!parsed.success) return { ok: false, message: '입력값을 확인해 주세요.' };

        try {
            return { ok: true, value: await action(parsed.data) };
        } catch (error) {
            if (error instanceof InputError) return { ok: false, message: error.message };
            console.error('Mail operation failed:', channel, error instanceof Error ? error.name : 'UnknownError');
            return { ok: false, message: '작업을 처리하지 못했습니다. 입력과 앱 설정을 확인한 뒤 다시 시도해 주세요.' };
        }
    });
}

function readConfiguration(file: string): Configuration | null {
    if (!existsSync(file)) return null;

    try {
        return configSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
        return null;
    }
}

function attachHandlers(): { store: BatchStore; runner: BatchRunner; cancelSignIn: () => void } {
    const userData = app.getPath('userData');
    mkdirSync(userData, { recursive: true });
    const configFile = join(userData, 'company-config.json');
    const store = new BatchStore({
        path: join(userData, 'deliveries.sqlite'),
        codec: {
            encrypt: (value) => safeStorage.encryptStringAsync(value),
            decrypt: async (value) => (await safeStorage.decryptStringAsync(value)).result,
        },
    });

    const openLoginPage = (origin: string) => async (url: string) => {
        if (new URL(url).origin !== origin) throw new InputError('로그인 주소를 확인해 주세요.');
        await shell.openExternal(url);
    };
    const microsoftConfiguration = __MAILER_CONFIGURATION__ ?? readConfiguration(configFile);
    const approvalGuide = (provider: Provider): ApprovalGuide | null => {
        const clientId = provider === 'microsoft' ? microsoftConfiguration?.clientId : __GOOGLE_CONFIGURATION__?.clientId;
        if (!clientId) return null;

        return {
            provider,
            clientId,
            adminLink: provider === 'microsoft' ? 'https://login.microsoftonline.com/organizations/adminconsent?client_id=' + clientId : null,
        };
    };
    const account = new AccountHub({
        microsoft: new MicrosoftAccount({
            config: microsoftConfiguration,
            openBrowser: openLoginPage('https://login.microsoftonline.com'),
        }),
        google: new GoogleAccount({
            config: __GOOGLE_CONFIGURATION__,
            openBrowser: openLoginPage('https://accounts.google.com'),
        }),
    });
    const catalog = new FileCatalog();
    const publishBatch = (batch: Batch) => {
        if (!window?.isDestroyed()) window?.webContents.send('mail:batch-changed', batch);
    };

    // 반송 알림은 발송 뒤 몇 분 늦게 도착할 수 있어 발송이 끝난 뒤 정해진 간격으로 다시 확인한다.
    const deliveryChecks = new Map<string, NodeJS.Timeout[]>();
    const checkDelivery = async (id: string) => {
        // 반송 알림 조회는 Microsoft 계정에서만 지원한다. Gmail은 읽기 권한을 요청하지 않는다.
        if (account.provider !== 'microsoft') return;

        try {
            const { owner } = account.requireIdentity();
            const batch = await store.get({ id, owner });
            const accepted = batch.rows.filter(({ status }) => status === 'accepted');
            if (accepted.length === 0) return;

            const bounced = await findBouncedAddresses({
                token: await account.getOwnerToken(owner),
                since: batch.createdAt,
                emails: accepted.map(({ email }) => email),
            });
            store.recordDelivery({
                batchId: id,
                results: accepted.map((row) => ({ id: row.id, delivery: bounced.has(row.email.toLowerCase()) ? 'bounced' : 'clear' })),
            });
            publishBatch(await runner.get({ id, owner }));
        } catch {
            // 로그아웃 상태이거나 받은편지함을 읽지 못하면 접수 상태 그대로 두고 다음 확인 때 다시 시도한다.
        }
    };
    const scheduleDeliveryChecks = (id: string) => {
        deliveryChecks.get(id)?.forEach(clearTimeout);
        deliveryChecks.set(id, deliveryCheckDelays.map((ms) => setTimeout(() => void checkDelivery(id), ms).unref()));
    };
    const runner: BatchRunner = new BatchRunner({
        store,
        getToken: (batch) => account.getToken(batch),
        submit: (request) => (account.provider === 'google' ? submitToGmail : submitToGraph)(request),
        notify: (batch) => {
            publishBatch(batch);
            if (!batch.running && batch.rows.some(({ status }) => status === 'accepted')) scheduleDeliveryChecks(batch.id);
        },
    });

    let reviewed: { approval: ApprovedBatch; confirmSharedFiles: boolean } | null = null;
    let starting = false;
    const noInput = z.undefined();
    const idInput = z.uuid();

    const ensureIdle = () => {
        if (runner.busy || starting) throw new InputError('현재 작업이 끝난 뒤 다시 시도해 주세요.');
    };

    const openDialog = async (options: Electron.OpenDialogOptions): Promise<string | null> => {
        if (!window) return null;
        const result = await dialog.showOpenDialog(window, options);
        return result.canceled ? null : result.filePaths[0] ?? null;
    };

    register({
        channel: 'get-company-access', schema: noInput, action: () => ({
            providers: account.availability,
        }),
    });

    async function signInOrRequestApproval(provider: Provider): Promise<SignInResult> {
        ensureIdle();
        try {
            return { status: 'signed-in', account: await account.signIn(provider) };
        } catch (error) {
            const guide = approvalGuide(provider);
            if (error instanceof ApprovalRequiredError && guide) return { status: 'approval-required', guide };
            throw error;
        }
    }

    register({ channel: 'get-account', schema: noInput, action: () => account.profile });
    register({ channel: 'sign-in', schema: z.enum(['microsoft', 'google']), action: (provider) => signInOrRequestApproval(provider) });
    register({ channel: 'get-approval-guide', schema: z.enum(['microsoft', 'google']), action: (provider) => approvalGuide(provider) });
    register({ channel: 'cancel-sign-in', schema: noInput, action: () => account.cancelSignIn() });
    register({
        channel: 'sign-out', schema: noInput, action: () => {
            ensureIdle();
            account.clear();
            reviewed = null;
        },
    });

    register({
        channel: 'import-excel', schema: noInput, action: async () => {
            const path = await openDialog({ properties: ['openFile'], filters: [{ name: 'Excel 통합 문서', extensions: ['xlsx'] }] });
            return path ? { name: basename(path), recipients: await importRecipients(path) } : null;
        },
    });
    register({
        channel: 'save-template', schema: noInput, action: async () => {
            if (!window) return false;
            const result = await dialog.showSaveDialog(window, {
                title: '수신자 엑셀 양식 저장',
                defaultPath: '수신자-양식.xlsx',
                filters: [{ name: 'Excel 통합 문서', extensions: ['xlsx'] }],
            });
            if (result.canceled || !result.filePath) return false;
            await saveWorkbookTemplate(result.filePath);
            return true;
        },
    });
    register({
        channel: 'select-folder', schema: noInput, action: async () => {
            const path = await openDialog({ properties: ['openDirectory'] });
            return path ? catalog.selectFolder(path) : null;
        },
    });
    register({
        channel: 'select-attachment', schema: noInput, action: async () => {
            const path = await openDialog({ properties: ['openFile'] });
            return path ? catalog.selectAttachment(path) : null;
        },
    });
    register({
        channel: 'open-attachment', schema: idInput, action: async (token) => {
            const file = catalog.getFile(token);
            if (!openableExtensions.has(extname(file.name).toLowerCase())) {
                shell.showItemInFolder(file.path);
                return 'located';
            }

            const error = await shell.openPath(file.path);
            if (error) throw new InputError('이 파일의 연결 프로그램이나 파일 위치를 확인해 주세요.');
            return 'opened';
        },
    });

    register({
        channel: 'review-draft', schema: draftSchema, action: async (draft) => {
            ensureIdle();
            if (new Set(draft.recipients.map(({ id }) => id)).size !== draft.recipients.length) {
                throw new InputError('검수 목록에 같은 행이 중복됐습니다.');
            }

            const identity = account.getIdentity();
            reviewed = null;
            const { approval, review } = await reviewMail({ draft, identity, catalog });
            if (account.getIdentity()?.owner !== identity?.owner) throw new InputError('발신 계정이 바뀌었습니다. 다시 검수해 주세요.');

            if (approval) reviewed = { approval, confirmSharedFiles: review.sharedFiles.length > 0 };
            return review;
        },
    });

    register({
        channel: 'start-batch', schema: confirmSchema, action: async ({ reviewId, confirmSharedFiles }) => {
            const identity = account.requireIdentity();
            ensureIdle();
            if (reviewed?.approval.id !== reviewId || reviewed.approval.owner !== identity.owner) {
                throw new InputError('이 작업을 다시 검수해 주세요.');
            }
            if (reviewed.confirmSharedFiles && !confirmSharedFiles) throw new InputError('여러 명에게 연결된 첨부를 확인해 주세요.');

            const approval = reviewed.approval;
            starting = true;
            try {
                if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new InputError('운영체제의 사용자 데이터 보호 기능(Windows 데이터 보호, macOS 키체인)을 확인해 주세요.');
                await store.create(approval);
                reviewed = null;
                return await runner.run({ id: approval.id, owner: identity.owner });
            } finally {
                starting = false;
            }
        },
    });
    register({ channel: 'list-batches', schema: noInput, action: () => store.list(account.requireIdentity().owner) });
    register({
        channel: 'get-batch', schema: idInput, action: (id) => {
            void checkDelivery(id);
            return runner.get({ id, owner: account.requireIdentity().owner });
        },
    });
    register({
        channel: 'resume-batch', schema: idInput, action: (id) => {
            ensureIdle();
            return runner.run({ id, owner: account.requireIdentity().owner });
        },
    });
    register({ channel: 'stop-batch', schema: idInput, action: (id) => runner.stop({ id, owner: account.requireIdentity().owner }) });

    return { store, runner, cancelSignIn: () => account.cancelSignIn() };
}

if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (window?.isMinimized()) window.restore();
        window?.focus();
    });

    void app.whenReady().then(() => {
        const { store, runner, cancelSignIn } = attachHandlers();
        createWindow();

        app.on('before-quit', (event) => {
            if (closeReady) return;
            event.preventDefault();
            if (closing) return;
            closing = true;
            cancelSignIn();
            void runner.shutdown().finally(() => {
                store.close();
                closeReady = true;
                app.quit();
            });
        });
    }).catch((error: unknown) => {
        console.error('Could not open the mailer:', error instanceof Error ? error.name : 'UnknownError');
        dialog.showErrorBox('첨부 메일 발송기', '작업 기록을 열지 못했습니다. 앱을 종료한 뒤 다시 시도해 주세요.');
        app.quit();
    });

    app.on('window-all-closed', () => app.quit());
}
