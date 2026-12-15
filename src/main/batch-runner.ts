import { setTimeout as delay } from 'node:timers/promises';
import type { Batch } from '../shared/contracts';
import type { BatchStore } from './batch-store';
import { readApprovedAttachment } from './files';
import type { DeliveryAttachment } from './files';
import type { MailEnvelope, Submission } from './graph';
import { InputError } from './input-error';
import type { ApprovedBatch, ApprovedRecipient } from './review';

interface ActiveRun {
    id: string;
    owner: string;
    controller: AbortController;
    finished?: Promise<void>;
}

interface Dependencies {
    store: BatchStore;
    getToken: (batch: ApprovedBatch) => Promise<string>;
    submit: (request: { token: string; mail: MailEnvelope; attachments: DeliveryAttachment[] }) => Promise<Submission>;
    notify: (batch: Batch) => void;
    intervalMs?: number;
}

const defaultInterval = 2500;
const pauseNote = '남은 행은 이 작업에서 이어서 보낼 수 있습니다.';

export class BatchRunner {
    private active: ActiveRun | null = null;
    private nextSendAt = 0;
    private closing = false;
    private readonly deps: Dependencies;

    constructor(deps: Dependencies) {
        this.deps = deps;
    }

    get busy(): boolean {
        return Boolean(this.active);
    }

    async get({ id, owner }: { id: string; owner: string }): Promise<Batch> {
        const batch = await this.deps.store.get({ id, owner });
        const active = this.active?.id === id && this.active.owner === owner ? this.active : null;
        return { ...batch, running: !!active, stopping: active?.controller.signal.aborted ?? false };
    }

    async run({ id, owner }: { id: string; owner: string }): Promise<Batch> {
        if (this.closing) throw new InputError('앱을 종료하는 중입니다.');
        if (this.active && (this.active.id !== id || this.active.owner !== owner)) {
            throw new InputError('현재 진행 중인 발송을 멈추거나 완료한 뒤 다시 시도해 주세요.');
        }
        if (this.active) return this.get({ id, owner });

        const active: ActiveRun = { id, owner, controller: new AbortController() };
        this.active = active;
        const loaded = this.deps.store.load({ id, owner });
        active.finished = this.runLoaded({ loaded, active });
        await loaded;
        return this.get({ id, owner });
    }

    async stop({ id, owner }: { id: string; owner: string }): Promise<Batch> {
        if (this.active?.id === id && this.active.owner === owner) this.active.controller.abort();
        return this.get({ id, owner });
    }

    async waitForIdle(): Promise<void> {
        await this.active?.finished;
    }

    async shutdown(): Promise<void> {
        this.closing = true;
        this.active?.controller.abort();
        await this.waitForIdle();
    }

    private async publish({ id, owner }: { id: string; owner: string }): Promise<void> {
        try {
            this.deps.notify(await this.get({ id, owner }));
        } catch {
            // UI updates are advisory. Reopening the task reads the persisted state.
        }
    }

    private async runLoaded({ loaded, active }: { loaded: Promise<ApprovedBatch | null>; active: ActiveRun }): Promise<void> {
        try {
            const batch = await loaded;
            if (batch) await this.execute({ batch, active });
        } catch {
            // Loading failures are also returned to the caller of run().
        } finally {
            this.active = null;
            await this.publish(active);
        }
    }

    private async execute({ batch, active }: { batch: ApprovedBatch; active: ActiveRun }): Promise<void> {
        const { store } = this.deps;
        const { id } = batch;
        const signal = active.controller.signal;

        try {
            const rows = new Map(batch.recipients.map((row) => [row.id, row]));
            for (const rowId of store.queued(id)) {
                if (signal.aborted) break;

                const row = rows.get(rowId);
                if (!row) throw new Error('승인본에서 수신자 정보를 찾을 수 없습니다.');
                const keepGoing = await this.sendRow({ batch, row, signal });
                if (!keepGoing) break;
            }

            if (signal.aborted && store.queued(id).length > 0) {
                store.setPause({ id, note: pauseNote, retryAt: store.getRetryAt(id) });
            }
        } catch {
            store.setPause({ id, note: '발송을 중단했습니다. 작업 기록을 확인한 뒤 앱을 다시 열어 주세요.' });
        }
    }

    private async sendRow({ batch, row, signal }: { batch: ApprovedBatch; row: ApprovedRecipient; signal: AbortSignal }): Promise<boolean> {
        const { store } = this.deps;
        const id = row.id;
        const batchId = batch.id;
        const recipientName = row.name.replace(/\s+/g, ' ').trim();
        const mail: MailEnvelope = {
            email: row.email,
            subject: batch.subject.replaceAll('{이름}', recipientName),
            body: batch.body.replaceAll('{이름}', recipientName),
        };

        for (let attempt = 0; attempt < 2; attempt++) {
            const wait = Math.max(this.nextSendAt, store.getRetryAt(batchId)) - Date.now();
            if (wait > 0) {
                try {
                    await delay(wait, undefined, { signal });
                } catch (error) {
                    if (signal.aborted) return false;
                    throw error;
                }
            }

            if (signal.aborted) return false;

            const attachments: DeliveryAttachment[] = [];
            try {
                for (const file of row.attachments) attachments.push(await readApprovedAttachment(file));
            } catch (error) {
                store.recordStatus({
                    batchId, id, from: 'queued', status: 'review',
                    note: error instanceof InputError ? error.message : '첨부파일을 다시 검수해 주세요.',
                });
                await this.publish(batch);
                return true;
            }

            let token;
            try {
                token = await this.deps.getToken(batch);
            } catch (error) {
                store.setPause({ id: batchId, note: error instanceof InputError ? error.message : '회사 계정에 다시 로그인해 주세요.' });
                return false;
            }

            if (signal.aborted) return false;
            store.setPause({ id: batchId, note: null });
            store.recordStatus({ batchId, id, from: 'queued', status: 'sending' });
            this.nextSendAt = Date.now() + (this.deps.intervalMs ?? defaultInterval);
            const submission = Promise.resolve()
                .then(() => this.deps.submit({ token, mail, attachments }))
                .catch((): Submission => ({
                    type: 'unknown',
                    note: '접수 여부가 불명확합니다. Outlook 보낸 편지함을 확인해 주세요.',
                }));
            await this.publish(batch);
            const result = await submission;

            if (result.type === 'throttled') {
                store.recordStatus({ batchId, id, from: 'sending', status: 'queued' });
                store.setPause({ id: batchId, note: 'Microsoft 365 발송 한도로 대기 중입니다. 시간이 지난 뒤 발송을 재개할 수 있습니다.', retryAt: result.retryAt });
                await this.publish(batch);
                continue;
            }

            if (result.type === 'auth') {
                store.recordStatus({ batchId, id, from: 'sending', status: 'queued' });
                store.setPause({ id: batchId, note: result.note });
                return false;
            }

            store.recordStatus({ batchId, id, from: 'sending', status: result.type, note: 'note' in result ? result.note : null });
            await this.publish(batch);
            if (result.type === 'unknown') {
                store.setPause({ id: batchId, note: result.note });
                return false;
            }

            return true;
        }

        return false;
    }
}
