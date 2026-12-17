import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Draft } from '../src/shared/contracts';
import { FileCatalog } from '../src/main/files';
import { createGraphPayload, submitToGraph } from '../src/main/graph';
import { reviewMail } from '../src/main/review';
import { importRecipients, saveWorkbookTemplate } from '../src/main/workbook';

let scratch: string;
vi.mock('../src/main/email-domain', () => ({
    checkMailDomain: async (domain: string) => domain.endsWith('.invalid') ? 'missing' : 'ok',
}));

const identity = { owner: 'operator', email: 'operator@example.com' };

beforeEach(async () => { scratch = await mkdtemp(join(tmpdir(), 'mailer-input-')); });
afterEach(async () => { await rm(scratch, { recursive: true, force: true }); });

describe('Excel input', () => {
    it('uses header names and numerically ordered attachment columns, preserving Unicode', async () => {
        const path = join(scratch, '수신자.xlsx');
        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet('테스트');

        sheet.addRow(['첨부파일2', '수신자명', '첨부파일1', '이메일', '첨부파일3']);
        sheet.addRow(['가_2.xlsx', '가람', '가.pdf', 'example-a@example.com', '가_3.txt']);
        sheet.addRow([]);
        sheet.addRow(['', '나래', '나.pdf', { text: 'example-b@example.com', hyperlink: 'mailto:example-b@example.com' }]);
        await workbook.xlsx.writeFile(path);

        const imported = await importRecipients(path);
        expect(imported.map(({ id: _id, ...row }) => row)).toEqual([
            { sourceRow: 2, name: '가람', email: 'example-a@example.com', attachments: [{ name: '가.pdf' }, { name: '가_2.xlsx' }, { name: '가_3.txt' }] },
            { sourceRow: 4, name: '나래', email: 'example-b@example.com', attachments: [{ name: '나.pdf' }] },
        ]);
    });

    it('generates the default blank workbook', async () => {
        const path = join(scratch, '양식.xlsx');
        await saveWorkbookTemplate(path);

        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(path);
        expect(workbook.worksheets[0]?.getRow(1).values).toEqual([, '수신자명', '이메일', '첨부파일1', '첨부파일2']);
    });

    it('rejects formulas in recipient input rather than trusting their cached result', async () => {
        const path = join(scratch, '수식.xlsx');
        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet('테스트');
        sheet.addRow(['이메일', '첨부파일1']);
        sheet.addRow([{ formula: 'A3', result: 'example-a@example.com' }, '가.pdf']);
        await workbook.xlsx.writeFile(path);

        await expect(importRecipients(path)).rejects.toThrow('A2');
    });
});

describe('review and Graph payload', () => {
    it('matches a folder independently of order, gives one recipient two attachments, and flags shared files', async () => {
        await Promise.all([
            writeFile(join(scratch, '나.pdf'), '나'),
            writeFile(join(scratch, '가.pdf'), '가 개인'),
            writeFile(join(scratch, '공통.txt'), '동일 안내'),
        ]);

        const catalog = new FileCatalog();
        const folder = await catalog.selectFolder(scratch);
        const draft: Draft = {
            folderId: folder.id, subject: '제목', body: '본문',
            recipients: [
                { id: randomUUID(), name: '가', email: ' EXAMPLE-A@example.com ', attachments: [{ name: '가.PDF' }, { name: '공통.txt' }] },
                { id: randomUUID(), name: '나', email: 'example-b@example.com', attachments: [{ name: '나.pdf' }, { name: '공통.txt' }] },
            ],
        };

        const { review, approval } = await reviewMail({ draft, identity, catalog });
        expect(review.sharedFiles).toEqual(['공통.txt']);
        expect(review.issues).toEqual([]);
        expect(approval?.recipients.map(({ email, attachments }) => [email, attachments.map(({ name }) => name)])).toEqual([
            ['example-a@example.com', ['가.pdf', '공통.txt']],
            ['example-b@example.com', ['나.pdf', '공통.txt']],
        ]);

        const offline = await reviewMail({ draft, identity: null, catalog });
        expect(offline.approval).toBeNull();
        expect(offline.review.rows.map(({ files }) => files.length)).toEqual([2, 2]);
    });

    it('blocks duplicate and malformed addresses, missing files, and same-name collisions', async () => {
        const folderPath = join(scratch, 'files');
        await mkdir(folderPath);
        await writeFile(join(folderPath, 'One.pdf'), 'first');
        await writeFile(join(folderPath, 'one.pdf'), 'second');

        // Exercise both Windows-like case-insensitive input and a distinct-name source.
        const catalog = new FileCatalog();
        const folder = await catalog.selectFolder(folderPath);
        const draft: Draft = {
            folderId: folder.id, subject: '제목', body: '본문',
            recipients: [
                { id: randomUUID(), name: '가', email: 'duplicate@example.com', attachments: [{ name: 'One.pdf' }] },
                { id: randomUUID(), name: '나', email: 'DUPLICATE@example.com', attachments: [{ name: '누락.pdf' }] },
                { id: randomUUID(), name: '다', email: 'not-an-address', attachments: [] },
            ],
        };

        const { review, approval } = await reviewMail({ draft, identity, catalog });
        expect(approval).toBeNull();
        expect(review.rows[0]?.issues).toContain('중복 수신자입니다.');
        if (folder.count === 2) expect(review.rows[0]?.issues.join(' ')).toContain('여러 개');
        expect(review.rows[1]?.issues.join(' ')).toContain('찾지 못했습니다');
        expect(review.rows[2]?.issues.join(' ')).toContain('이메일 주소');
    });

    it('serializes checked attachments for exactly one recipient', async () => {
        const mail = { email: 'example-a@example.com', subject: '제목', body: '공통\n내용' };
        const bytes = Buffer.from('합성 첨부');
        const attachments = [{ name: '가.pdf', mimeType: 'application/pdf', bytes }];
        const payload = createGraphPayload({ mail, attachments: [{ ...attachments[0]!, contentBytes: bytes.toString('base64') }] });

        expect(payload.message.toRecipients).toEqual([{ emailAddress: { address: mail.email } }]);
        expect('from' in payload.message).toBe(false);

        const result = await submitToGraph({
            token: 'fake',
            mail,
            attachments,
            request: async (url) => {
                expect(String(url)).toMatch(/\/me\/sendMail$/);
                return new Response(null, { status: 202 });
            },
        });
        expect(result.type).toBe('accepted');
    });

    it('sends 3 MB or larger attachments through a draft and upload session', async () => {
        const mail = { email: 'example-a@example.com', subject: '제목', body: '본문' };
        const big = Buffer.alloc(5_000_000, 1);
        const small = Buffer.from('작은 파일');
        const calls: string[] = [];
        const ranges: string[] = [];

        const result = await submitToGraph({
            token: 'fake',
            mail,
            attachments: [
                { name: '작은.pdf', mimeType: 'application/pdf', bytes: small },
                { name: '큰.pdf', mimeType: 'application/pdf', bytes: big },
            ],
            request: async (url, init) => {
                const target = String(url);
                calls.push((init?.method ?? 'GET') + ' ' + target.replace('https://graph.microsoft.com/v1.0', '').replace(/messages\/[^/]+/, 'messages/ID'));
                if (target.endsWith('/me/messages')) {
                    expect(JSON.parse(String(init?.body)).attachments).toHaveLength(1);
                    return Response.json({ id: 'draft-1' }, { status: 201 });
                }
                if (target.endsWith('/createUploadSession')) return Response.json({ uploadUrl: 'https://upload.example/session' });
                if (target === 'https://upload.example/session') {
                    expect((init?.headers as Record<string, string>).Authorization).toBeUndefined();
                    ranges.push((init?.headers as Record<string, string>)['Content-Range']!);
                    return new Response(null, { status: ranges.length === 2 ? 201 : 200 });
                }
                return new Response(null, { status: 202 });
            },
        });

        expect(result.type).toBe('accepted');
        expect(ranges).toEqual(['bytes 0-3932159/5000000', 'bytes 3932160-4999999/5000000']);
        expect(calls.at(-1)).toBe('POST /me/messages/ID/send');
        expect(calls).not.toContain('DELETE /me/messages/ID');
    });

    it('discards the draft when an upload fails so nothing is sent', async () => {
        const calls: string[] = [];
        const result = await submitToGraph({
            token: 'fake',
            mail: { email: 'example-a@example.com', subject: '제목', body: '본문' },
            attachments: [{ name: '큰.pdf', mimeType: 'application/pdf', bytes: Buffer.alloc(3_500_000, 1) }],
            request: async (url, init) => {
                const target = String(url);
                calls.push(init?.method ?? 'GET');
                if (target.endsWith('/me/messages')) return Response.json({ id: 'draft-1' }, { status: 201 });
                if (target.endsWith('/createUploadSession')) return Response.json({ uploadUrl: 'https://upload.example/session' });
                if (target === 'https://upload.example/session') return new Response(null, { status: 500 });
                return new Response(null, { status: 204 });
            },
        });

        expect(result.type).toBe('failed');
        expect(calls).toContain('DELETE');
        expect(calls).not.toContain('POST /send');
    });

    it('allows any recipient domain and blocks a mail whose attachments exceed 18 MB', async () => {
        await Promise.all([
            writeFile(join(scratch, 'a.bin'), Buffer.alloc(10_000_000, 1)),
            writeFile(join(scratch, 'b.bin'), Buffer.alloc(9_000_000, 2)),
        ]);
        const catalog = new FileCatalog();
        const folder = await catalog.selectFolder(scratch);
        const { review } = await reviewMail({
            draft: {
                folderId: folder.id, subject: '제목', body: '본문',
                recipients: [
                    { id: randomUUID(), name: '가', email: 'person@example.com', attachments: [{ name: 'a.bin' }] },
                    { id: randomUUID(), name: '나', email: 'other@example.com', attachments: [{ name: 'a.bin' }, { name: 'b.bin' }] },
                ],
            },
            identity, catalog,
        });

        expect(review.rows[0]?.issues).toEqual([]);
        expect(review.rows[1]?.issues.join(' ')).toContain('용량 초과');
    });

    it('allows recipients without attachments and adds common attachments to everyone once', async () => {
        await Promise.all([
            writeFile(join(scratch, '개인.pdf'), '개인'),
            writeFile(join(scratch, '공통.pdf'), '공통'),
        ]);
        const catalog = new FileCatalog();
        const folder = await catalog.selectFolder(scratch);
        const common = catalog.selectAttachment(join(scratch, '공통.pdf'));
        const { review, approval } = await reviewMail({
            draft: {
                folderId: folder.id, subject: '제목', body: '본문', commonAttachments: [common],
                recipients: [
                    { id: randomUUID(), name: '가', email: 'a@example.com', attachments: [] },
                    { id: randomUUID(), name: '나', email: 'b@example.com', attachments: [{ name: '개인.pdf' }, { name: '공통.pdf' }] },
                ],
            },
            identity, catalog,
        });

        expect(review.issues).toEqual([]);
        expect(review.rows.map(({ issues }) => issues)).toEqual([[], []]);
        expect(approval?.recipients.map(({ attachments }) => attachments.map(({ name }) => name))).toEqual([['공통.pdf'], ['개인.pdf', '공통.pdf']]);
        expect(review.sharedFiles).toEqual([]);

        const noFiles = await reviewMail({
            draft: { subject: '제목', body: '본문', recipients: [{ id: randomUUID(), name: '다', email: 'c@example.com', attachments: [] }] },
            identity, catalog,
        });
        expect(noFiles.approval?.recipients[0]?.attachments).toEqual([]);
    });

    it('flags malformed addresses and domains that cannot receive mail', async () => {
        const catalog = new FileCatalog();
        const { review } = await reviewMail({
            draft: {
                subject: '제목', body: '본문',
                recipients: [
                    { id: randomUUID(), name: '가', email: 'person@gmial.invalid', attachments: [] },
                    { id: randomUUID(), name: '나', email: 'no-at-sign.example.com', attachments: [] },
                    { id: randomUUID(), name: '다', email: 'ok@example.com', attachments: [] },
                ],
            },
            identity, catalog,
        });

        expect(review.rows[0]?.issues.join(' ')).toContain('받을 수 없는 도메인');
        expect(review.rows[1]?.issues.join(' ')).toContain('형식');
        expect(review.rows[2]?.issues).toEqual([]);
    });
});
