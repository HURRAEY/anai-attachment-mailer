import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BatchRunner } from '../src/main/batch-runner';
import { BatchStore } from '../src/main/batch-store';
import { FileCatalog } from '../src/main/files';
import type { ApprovedBatch } from '../src/main/review';
import type { Submission } from '../src/main/graph';

const owner = 'test account';
const codec = {
    encrypt: async (value: string): Promise<Buffer> => Buffer.from(value),
    decrypt: async (value: Buffer): Promise<string> => value.toString(),
};

let scratch: string;
let path: string;
let store: BatchStore;

beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'mailer-delivery-'));
    path = join(scratch, 'state.sqlite');
    store = new BatchStore({ path, codec });
});

afterEach(async () => {
    store.close();
    await rm(scratch, { recursive: true, force: true });
});

async function makeBatch(count: number): Promise<ApprovedBatch> {
    const catalog = new FileCatalog();
    const a = join(scratch, '첫.pdf');
    const b = join(scratch, '둘.xlsx');
    const c = join(scratch, '셋.pdf');

    await Promise.all([writeFile(a, '첨부 A'), writeFile(b, '첨부 B'), writeFile(c, '첨부 C')]);
    const files = await Promise.all([a, b, c].map((file) => catalog.checkAttachment({ attachment: catalog.selectAttachment(file) })));
    const [first, second, third] = files;
    if (!first || !second || !third) throw new Error('Fixture setup failed.');

    return {
        id: randomUUID(), owner, sender: 'operator@example.com', subject: '공통 제목', body: '공통 본문',
        recipients: Array.from({ length: count }, (_, index) => ({
            id: randomUUID(),
            name: '테스트 직원 ' + index,
            email: 'example-' + index + '@example.com',
            attachments: index % 2 === 0 ? [first, second] : [third],
        })),
    };
}

function makeRunner(submit: ConstructorParameters<typeof BatchRunner>[0]['submit']): BatchRunner {
    return new BatchRunner({ store, submit, getToken: async () => 'fake', notify: () => undefined, intervalMs: 0 });
}

describe('Recipient deliveries', () => {
    it.each([40, 200])('sends %i rows sequentially with their exact attachments and one start per approved batch', async (count) => {
        const batch = await makeBatch(count);
        let inFlight = 0;
        let calls = 0;
        const received: Array<{ email: string; files: string[]; text: string[] }> = [];

        const runner = makeRunner(async ({ mail, attachments }) => {
            calls++;
            inFlight++;
            expect(inFlight).toBe(1);
            expect(mail.subject).toBe(batch.subject);
            expect(mail.body).toBe(batch.body);

            received.push({ email: mail.email, files: attachments.map(({ name }) => name), text: attachments.map(({ bytes }) => bytes.toString()) });
            await new Promise<void>((resolve) => setImmediate(resolve));
            inFlight--;
            return { type: 'accepted' };
        });

        await Promise.all([store.create(batch), store.create(batch)]);
        await Promise.all([runner.run(batch), runner.run(batch)]);
        await runner.waitForIdle();

        expect(calls).toBe(count);
        expect(received[0]).toEqual({ email: 'example-0@example.com', files: ['첫.pdf', '둘.xlsx'], text: ['첨부 A', '첨부 B'] });
        expect(received[1]).toEqual({ email: 'example-1@example.com', files: ['셋.pdf'], text: ['첨부 C'] });
        expect(new Set(received.map(({ email }) => email)).size).toBe(count);
        expect((await runner.get(batch)).rows.every(({ status }) => status === 'accepted')).toBe(true);
        expect(await store.load(batch)).toBeNull();
        await runner.run(batch);
        expect(calls).toBe(count);
    });

    it('pauses on an uncertain response and never retries that row', async () => {
        const batch = await makeBatch(3);
        const called: string[] = [];
        const runner = makeRunner(async ({ mail }) => {
            called.push(mail.email);
            if (called.length === 1) throw new Error('Disconnected after invoking transport.');
            return { type: 'accepted' };
        });

        await store.create(batch);
        await runner.run(batch);
        await runner.waitForIdle();
        expect((await runner.get(batch)).rows.map(({ status }) => status)).toEqual(['unknown', 'queued', 'queued']);

        await runner.run(batch);
        await runner.waitForIdle();
        expect(called).toEqual(batch.recipients.map(({ email }) => email));
        expect((await runner.get(batch)).rows.map(({ status }) => status)).toEqual(['unknown', 'accepted', 'accepted']);
    });

    it('marks only the interrupted in-flight row as uncertain when reopening the database', async () => {
        const batch = await makeBatch(3);
        await store.create(batch);
        const [accepted, interrupted] = batch.recipients;
        if (!accepted || !interrupted) throw new Error('Fixture setup failed.');

        store.recordStatus({ batchId: batch.id, id: accepted.id, from: 'queued', status: 'sending' });
        store.recordStatus({ batchId: batch.id, id: accepted.id, from: 'sending', status: 'accepted' });
        store.recordStatus({ batchId: batch.id, id: interrupted.id, from: 'queued', status: 'sending' });
        store.close();
        store = new BatchStore({ path, codec });

        const called: string[] = [];
        const runner = makeRunner(async ({ mail }) => {
            called.push(mail.email);
            return { type: 'accepted' };
        });
        expect((await runner.get(batch)).rows.map(({ status }) => status)).toEqual(['accepted', 'unknown', 'queued']);
        await runner.run(batch);
        await runner.waitForIdle();
        expect(called).toEqual(['example-2@example.com']);
        await expect(store.get({ id: batch.id, owner: 'other account' })).rejects.toThrow('이 계정에서');
    });

    it('stores bounce check results only for accepted rows and keeps them after reopening', async () => {
        const batch = await makeBatch(2);
        await store.create(batch);
        const [first, second] = batch.recipients;
        if (!first || !second) throw new Error('Fixture setup failed.');

        store.recordStatus({ batchId: batch.id, id: first.id, from: 'queued', status: 'sending' });
        store.recordStatus({ batchId: batch.id, id: first.id, from: 'sending', status: 'accepted' });
        store.recordDelivery({ batchId: batch.id, results: [{ id: first.id, delivery: 'bounced' }, { id: second.id, delivery: 'clear' }] });
        store.close();
        store = new BatchStore({ path, codec });

        const loaded = await store.get({ id: batch.id, owner: batch.owner });
        expect(loaded.rows.map(({ delivery }) => delivery)).toEqual(['bounced', null]);
        expect(loaded.deliveryCheckedAt).not.toBeNull();
    });

    it('skips changed content with the same size and sends only unaffected rows', async () => {
        const batch = await makeBatch(2);
        const file = batch.recipients[0]?.attachments[0];
        if (!file) throw new Error('Fixture setup failed.');

        await store.create(batch);
        await writeFile(file.path, '첨부 X');
        const sent: string[] = [];
        const runner = makeRunner(async ({ mail }) => {
            sent.push(mail.email);
            return { type: 'accepted' };
        });

        await runner.run(batch);
        await runner.waitForIdle();
        expect(sent).toEqual(['example-1@example.com']);
        expect((await runner.get(batch)).rows.map(({ status }) => status)).toEqual(['review', 'accepted']);
    });

    it('stops after the in-flight request and resumes only pending rows', async () => {
        const batch = await makeBatch(2);
        const sent: string[] = [];
        let requestStarted!: () => void;
        let finishRequest!: (request: Submission) => void;
        const started = new Promise<void>((resolve) => { requestStarted = resolve; });
        const pending = new Promise<Submission>((resolve) => { finishRequest = resolve; });
        const runner = makeRunner(async ({ mail }) => {
            sent.push(mail.email);
            if (sent.length !== 1) return { type: 'accepted' };
            requestStarted();
            return pending;
        });

        await store.create(batch);
        await runner.run(batch);
        await started;
        await runner.stop(batch);
        finishRequest({ type: 'accepted' });
        await runner.waitForIdle();
        expect((await runner.get(batch)).rows.map(({ status }) => status)).toEqual(['accepted', 'queued']);

        await runner.run(batch);
        await runner.waitForIdle();
        expect(sent).toEqual(['example-0@example.com', 'example-1@example.com']);
    });

    it('honors Retry-After before retrying a confirmed throttled request', async () => {
        const batch = await makeBatch(1);
        const calls: number[] = [];
        const runner = makeRunner(async () => {
            calls.push(Date.now());
            return calls.length === 1 ? { type: 'throttled', retryAt: Date.now() + 25 } : { type: 'accepted' };
        });

        await store.create(batch);
        await runner.run(batch);
        await runner.waitForIdle();
        expect(calls).toHaveLength(2);
        expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(24);
        expect((await runner.get(batch)).rows[0]?.status).toBe('accepted');
    });
});
