import { DatabaseSync } from 'node:sqlite';
import type { Batch, BatchSummary, DeliveryRow, DeliveryStatus } from '../shared/contracts';
import { InputError } from './input-error';
import type { ApprovedBatch } from './review';

interface Codec {
    encrypt(value: string): Promise<Buffer>;
    decrypt(value: Buffer): Promise<string>;
}

interface StoredBatch {
    id: string;
    createdAt: string;
    details: Uint8Array;
    snapshot: Uint8Array | null;
    note: string | null;
    retryAt: number;
    deliveryCheckedAt: string | null;
}

interface StoredRow {
    id: string;
    status: DeliveryStatus;
    note: string | null;
    delivery: DeliveryRow['delivery'];
}

interface BatchDetails {
    sender: string;
    subject: string;
    rows: Array<Pick<DeliveryRow, 'id' | 'name' | 'email' | 'files'>>;
}

const interrupted = '발송 중 앱이 종료됐습니다. 이 행은 Outlook 보낸 편지함에서 확인해 주세요.';

export class BatchStore {
    private readonly db: DatabaseSync;
    private readonly codec: Codec;

    constructor({ path, codec }: { path: string; codec: Codec }) {
        this.db = new DatabaseSync(path);
        this.codec = codec;
        this.db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA foreign_keys = ON;
            PRAGMA secure_delete = ON;
            CREATE TABLE IF NOT EXISTS batches (
                id TEXT PRIMARY KEY,
                owner TEXT NOT NULL,
                createdAt TEXT NOT NULL,
                details BLOB NOT NULL,
                snapshot BLOB,
                note TEXT,
                retryAt INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS batches_by_owner ON batches(owner, createdAt);
            CREATE TABLE IF NOT EXISTS deliveries (
                batchId TEXT NOT NULL REFERENCES batches(id),
                id TEXT NOT NULL,
                position INTEGER NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('queued', 'sending', 'accepted', 'failed', 'review', 'unknown')),
                note TEXT,
                PRIMARY KEY (batchId, id)
            );
            CREATE INDEX IF NOT EXISTS deliveries_by_position ON deliveries(batchId, position);
        `);

        this.addColumn('batches', 'deliveryCheckedAt', 'TEXT');
        this.addColumn('deliveries', 'delivery', 'TEXT');

        this.transaction(() => {
            this.db.prepare(`
                UPDATE batches SET note = ?
                WHERE EXISTS (SELECT 1 FROM deliveries WHERE batchId = batches.id AND status = 'sending')
            `).run(interrupted);
            this.db.prepare("UPDATE deliveries SET status = 'unknown', note = ? WHERE status = 'sending'").run(interrupted);
            this.purgeSettledSnapshots();
        });
    }

    private addColumn(table: string, column: string, type: string): void {
        const columns = this.db.prepare('PRAGMA table_info(' + table + ')').all() as Array<{ name: string }>;
        if (!columns.some(({ name }) => name === column)) this.db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + type);
    }

    close(): void {
        this.db.close();
    }

    private transaction(work: () => void): void {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            work();
            this.db.exec('COMMIT');
        } catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
        }
    }

    private purgeSettledSnapshots(batchId?: string): void {
        this.db.prepare(`
            UPDATE batches SET snapshot = NULL
            WHERE snapshot IS NOT NULL AND (? IS NULL OR id = ?)
            AND NOT EXISTS (SELECT 1 FROM deliveries WHERE batchId = batches.id AND status IN ('queued', 'sending'))
        `).run(batchId ?? null, batchId ?? null);
    }

    async create(batch: ApprovedBatch): Promise<void> {
        const details: BatchDetails = {
            sender: batch.sender,
            subject: batch.subject,
            rows: batch.recipients.map(({ id, name, email, attachments }) => ({ id, name, email, files: attachments.map((file) => file.name) })),
        };
        const [encodedDetails, snapshot] = await Promise.all([
            this.codec.encrypt(JSON.stringify(details)),
            this.codec.encrypt(JSON.stringify(batch)),
        ]);

        this.transaction(() => {
            const inserted = this.db.prepare('INSERT OR IGNORE INTO batches(id, owner, createdAt, details, snapshot) VALUES (?, ?, ?, ?, ?)')
                .run(batch.id, batch.owner, new Date().toISOString(), encodedDetails, snapshot);
            if (inserted.changes === 0) return;

            const insert = this.db.prepare("INSERT INTO deliveries(batchId, id, position, status) VALUES (?, ?, ?, 'queued')");
            batch.recipients.forEach((recipient, index) => insert.run(batch.id, recipient.id, index));
        });
    }

    private read({ id, owner }: { id: string; owner: string }): StoredBatch {
        const record = this.db.prepare('SELECT id, createdAt, details, snapshot, note, retryAt, deliveryCheckedAt FROM batches WHERE id = ? AND owner = ?')
            .get(id, owner) as StoredBatch | undefined;
        if (!record) throw new InputError('이 회사 계정에서 작업을 찾을 수 없습니다.');
        return record;
    }

    private async decode<T>(value: Uint8Array): Promise<T> {
        return JSON.parse(await this.codec.decrypt(Buffer.from(value))) as T;
    }

    async get({ id, owner }: { id: string; owner: string }): Promise<Batch> {
        const entry = this.read({ id, owner });
        const details = await this.decode<BatchDetails>(entry.details);
        const statuses = this.db.prepare('SELECT id, status, note, delivery FROM deliveries WHERE batchId = ? ORDER BY position')
            .all(id) as unknown as StoredRow[];
        const byId = new Map(statuses.map((row) => [row.id, row]));
        const rows = details.rows.map((row): DeliveryRow => {
            const delivery = byId.get(row.id);
            if (!delivery) throw new Error('발송 기록과 수신자 상태의 연결이 손상됐습니다.');
            return { ...row, ...delivery };
        });

        return {
            id,
            sender: details.sender,
            subject: details.subject,
            createdAt: entry.createdAt,
            total: rows.length,
            remaining: rows.filter(({ status }) => status === 'queued').length,
            running: false,
            stopping: false,
            note: entry.note,
            deliveryCheckedAt: entry.deliveryCheckedAt,
            rows,
        };
    }

    async list(owner: string): Promise<BatchSummary[]> {
        const records = this.db.prepare(`
            SELECT id, details, createdAt,
                (SELECT COUNT(*) FROM deliveries WHERE batchId = batches.id AND status = 'queued') AS remaining
            FROM batches WHERE owner = ? ORDER BY createdAt DESC, rowid DESC
        `).all(owner) as unknown as Array<Pick<StoredBatch, 'id' | 'details' | 'createdAt'> & { remaining: number }>;

        return Promise.all(records.map(async ({ id, details, createdAt, remaining }) => {
            const decoded = await this.decode<BatchDetails>(details);
            return { id, sender: decoded.sender, subject: decoded.subject, total: decoded.rows.length, createdAt, remaining };
        }));
    }

    async load({ id, owner }: { id: string; owner: string }): Promise<ApprovedBatch | null> {
        const { snapshot } = this.read({ id, owner });
        return snapshot ? this.decode<ApprovedBatch>(snapshot) : null;
    }

    queued(batchId: string): string[] {
        const rows = this.db.prepare("SELECT id FROM deliveries WHERE batchId = ? AND status = 'queued' ORDER BY position")
            .all(batchId) as Array<{ id: string }>;

        return rows.map(({ id }) => id);
    }

    recordStatus({ batchId, id, from, status, note = null }: {
        batchId: string;
        id: string;
        from: 'queued' | 'sending';
        status: DeliveryStatus;
        note?: string | null;
    }): void {
        this.transaction(() => {
            const result = this.db.prepare('UPDATE deliveries SET status = ?, note = ? WHERE batchId = ? AND id = ? AND status = ?')
                .run(status, note, batchId, id, from);
            if (result.changes !== 1) throw new Error('발송 상태 전이가 일치하지 않습니다.');

            if (status !== 'sending' && status !== 'queued') this.purgeSettledSnapshots(batchId);
        });
    }

    recordDelivery({ batchId, results }: { batchId: string; results: Array<{ id: string; delivery: 'bounced' | 'clear' }> }): void {
        this.transaction(() => {
            const update = this.db.prepare("UPDATE deliveries SET delivery = ? WHERE batchId = ? AND id = ? AND status = 'accepted'");
            for (const { id, delivery } of results) update.run(delivery, batchId, id);
            this.db.prepare('UPDATE batches SET deliveryCheckedAt = ? WHERE id = ?').run(new Date().toISOString(), batchId);
        });
    }

    getRetryAt(batchId: string): number {
        const row = this.db.prepare('SELECT retryAt FROM batches WHERE id = ?').get(batchId);
        return Number(row?.retryAt ?? 0);
    }

    setPause({ id, note, retryAt = 0 }: { id: string; note: string | null; retryAt?: number }): void {
        this.db.prepare('UPDATE batches SET note = ?, retryAt = ? WHERE id = ?').run(note, retryAt, id);
    }
}
