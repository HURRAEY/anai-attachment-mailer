import { contextBridge, ipcRenderer } from 'electron';
import type { Batch, ConfirmRequest, Draft, MailerApi, Provider } from './shared/contracts';

type Reply<T> = { ok: true; value: T } | { ok: false; message: string };

async function invoke<T>(channel: string, input?: unknown): Promise<T> {
    const result = await ipcRenderer.invoke('mail:' + channel, input) as Reply<T>;
    if (!result.ok) throw new Error(result.message);
    return result.value;
}

const api: MailerApi = {
    getCompanyAccess: () => invoke('get-company-access'),
    getApprovalGuide: (provider: Provider) => invoke('get-approval-guide', provider),
    getAccount: () => invoke('get-account'),
    signIn: (provider: Provider) => invoke('sign-in', provider),
    cancelSignIn: () => invoke('cancel-sign-in'),
    signOut: () => invoke('sign-out'),
    importExcel: () => invoke('import-excel'),
    saveTemplate: () => invoke('save-template'),
    selectFolder: () => invoke('select-folder'),
    selectAttachment: () => invoke('select-attachment'),
    openAttachment: (token: string) => invoke('open-attachment', token),
    reviewDraft: (draft: Draft) => invoke('review-draft', draft),
    startBatch: (confirm: ConfirmRequest) => invoke('start-batch', confirm),
    listBatches: () => invoke('list-batches'),
    getBatch: (id: string) => invoke('get-batch', id),
    resumeBatch: (id: string) => invoke('resume-batch', id),
    stopBatch: (id: string) => invoke('stop-batch', id),
    onBatchChanged: (listener) => {
        const callback = (_event: Electron.IpcRendererEvent, batch: Batch) => listener(batch);
        ipcRenderer.on('mail:batch-changed', callback);
        return () => ipcRenderer.removeListener('mail:batch-changed', callback);
    },
};

contextBridge.exposeInMainWorld('mailer', api);
