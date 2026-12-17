import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { Account, Batch, BatchSummary, Draft, MailerApi, Recipient } from '../src/shared/contracts';

const recipients: Recipient[] = [
    { id: randomUUID(), sourceRow: 2, name: '예시 직원 A', email: 'example-a@example.com', attachments: [{ name: '정산_A.pdf' }, { name: '공통_안내.xlsx' }] },
    { id: randomUUID(), sourceRow: 3, name: '예시 직원 B', email: 'example-b@example.com', attachments: [{ name: '정산_B.pdf' }] },
    { id: randomUUID(), sourceRow: 4, name: '예시 직원 C', email: 'example-c@example.com', attachments: [{ name: '정산_C.pdf' }, { name: '공통_안내.xlsx' }] },
];

test.beforeEach(async ({ page }) => {
    await page.addInitScript(({ rows, reviewId, fileToken, folderId }) => {
        let opened: string | null = null;
        let startCount = 0;
        let lastReview: Draft | null = null;
        const configured = new URL(window.location.href).searchParams.get('unconfigured') !== '1';
        const operator: Account = { email: 'operator@example.com', name: '예시 담당자', provider: 'microsoft' };
        let account: Account | null = configured ? operator : null;
        let loginCount = 0;
        let history: BatchSummary[] = [];
        let batch: Batch | null = null;
        const listeners = new Set<(next: Batch) => void>();

        const mock: MailerApi = {
            getCompanyAccess: async () => ({ providers: { microsoft: configured, google: configured } }),
            getAccount: async () => account,
            cancelSignIn: async () => undefined,
            signIn: async (provider) => {
                if (!configured) throw new Error('이 설치본에는 로그인 정보가 없습니다.');
                loginCount++;
                account = provider === 'google' ? { email: 'operator@gmail.example', name: '구글 담당자', provider } : operator;
                return { status: 'signed-in', account };
            },
            getApprovalGuide: async (provider) => ({ provider, clientId: 'client-id', adminLink: provider === 'microsoft' ? 'https://login.microsoftonline.com/organizations/adminconsent?client_id=client-id' : null }),
            signOut: async () => { account = null; },
            importExcel: async () => ({ name: '수신자_예시.xlsx', recipients: rows }),
            saveTemplate: async () => true,
            selectFolder: async () => ({ id: folderId, name: '12월 첨부파일', count: 4 }),
            selectAttachment: async () => ({ name: '새로_지정.pdf', token: fileToken }),
            openAttachment: async (token) => { opened = token; return 'opened'; },
            reviewDraft: async (draft) => {
                lastReview = draft;
                return {
                    id: reviewId,
                    sender: account?.email ?? 'operator@example.com',
                    issues: [],
                    sharedFiles: ['공통_안내.xlsx'],
                    rows: draft.recipients.map((row) => ({
                        id: row.id,
                        issues: [],
                        files: row.attachments.map(({ name }) => ({ name, size: 150_000, token: fileToken })),
                    })),
                };
            },
            startBatch: async ({ confirmSharedFiles }) => {
                if (!lastReview || !confirmSharedFiles) throw new Error('Approval missing');
                startCount++;
                batch = {
                    id: reviewId,
                    createdAt: new Date().toISOString(),
                    subject: lastReview.subject,
                    sender: 'operator@example.com',
                    total: rows.length,
                    remaining: 1,
                    running: false,
                    stopping: false,
                    note: null,
                    deliveryCheckedAt: null,
                    rows: lastReview.recipients.map((row, index) => ({
                        id: row.id, name: row.name, email: row.email, files: row.attachments.map(({ name }) => name),
                        status: index === 0 ? 'accepted' : index === 1 ? 'unknown' : 'queued', note: null, delivery: null,
                    })),
                };
                history = [batch];
                return batch;
            },
            listBatches: async () => history,
            getBatch: async () => {
                if (!batch) throw new Error('Missing batch');
                return batch;
            },
            resumeBatch: async () => {
                if (!batch) throw new Error('Missing batch');
                batch = {
                    ...batch, remaining: 0,
                    rows: batch.rows.map((row) => row.status === 'queued' ? { ...row, status: 'accepted' } : row),
                };
                listeners.forEach((listener) => { if (batch) listener(batch); });
                return batch;
            },
            stopBatch: async () => { throw new Error('Not used by this browser test'); },
            onBatchChanged: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
        };

        window.mailer = mock;
        Reflect.set(window, 'testBatch', () => batch);
        Reflect.set(window, 'testPush', (next: Batch) => {
            batch = next;
            listeners.forEach((listener) => listener(next));
        });
        Object.defineProperty(window, 'testState', {
            get: () => ({ opened, startCount, loginCount }),
        });
    }, { rows: recipients, reviewId: randomUUID(), fileToken: randomUUID(), folderId: randomUUID() });
});

test('reviews multiple attachments, requires confirmation, and resumes remaining rows', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto('/');
    await expect(page.getByTitle('operator@example.com', { exact: true })).toBeVisible();
    await page.getByLabel('제목', { exact: true }).fill('12월 서류 전달');
    await page.getByLabel('본문', { exact: true }).fill('안녕하세요. 첨부파일을 확인해 주세요.');
    await page.getByRole('button', { name: /수신자 엑셀/ }).click();
    await page.getByRole('button', { name: /첨부파일 폴더/ }).click();
    await page.locator('main').getByRole('button', { name: '첨부 검수' }).click();
    await expect(page.getByText('3 / 3명 매칭 완료')).toBeVisible();

    await page.getByRole('button', { name: '정산_A.pdf', exact: true }).click();
    await expect.poll(async () => page.evaluate(() => Reflect.get(window, 'testState').opened)).toBeTruthy();
    await page.getByRole('button', { name: '최종 확인' }).click();
    const confirmation = page.getByRole('dialog', { name: '3명에게 개별 발송할까요?' });
    await expect(confirmation).toBeVisible();
    await expect(confirmation.getByText('정산_A.pdf, 공통_안내.xlsx', { exact: true })).toBeVisible();
    await expect(confirmation.getByText('12월 서류 전달', { exact: true })).toBeVisible();
    await expect(confirmation.getByRole('button', { name: '3명에게 개별 발송' })).toBeDisabled();
    await expect(confirmation.getByRole('button', { name: '검수로 돌아가기' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(confirmation).toBeHidden();
    expect(await page.evaluate(() => Reflect.get(window, 'testState').startCount)).toBe(0);

    await page.getByRole('button', { name: '최종 확인' }).click();
    await confirmation.getByRole('checkbox').check();
    await confirmation.getByRole('button', { name: '3명에게 개별 발송' }).click();
    await expect(page.getByRole('heading', { name: '발송 결과' })).toBeVisible();
    await expect(page.getByText('확인 필요', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '발송 재개' }).click();
    await expect(page.getByText('발송 요청 접수', { exact: true })).toHaveCount(2);
    await expect(page.getByText('확인 필요', { exact: true })).toHaveCount(1);
    await page.evaluate(() => {
        // 메인 프로세스가 반송 확인 결과를 push하는 상황을 흉내낸다.
        const current = Reflect.get(window, 'testBatch')();
        Reflect.get(window, 'testPush')({
            ...current, deliveryCheckedAt: new Date().toISOString(),
            rows: current.rows.map((row: { status: string }, index: number) => row.status === 'accepted' ? { ...row, delivery: index === 0 ? 'bounced' : 'clear' } : row),
        });
    });
    await expect(page.getByText('Failed', { exact: true })).toHaveCount(1);
    await expect(page.getByText('Sent', { exact: true })).toHaveCount(1);
    expect(errors).toEqual([]);
});

test('supports manual replacement and keeps the main window within the minimum size', async ({ page }) => {
    await page.setViewportSize({ width: 940, height: 690 });
    await page.goto('/');
    await page.getByRole('button', { name: /수신자 엑셀/ }).click();
    await page.getByRole('button', { name: '2번 행 정산_A.pdf 바꾸기' }).click();
    await expect(page.getByRole('button', { name: '새로_지정.pdf', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(940);
});

test('starts company login directly without showing registration fields', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: '로그아웃' }).click();

    await page.getByRole('button', { name: 'Microsoft로 로그인' }).click();
    await expect(page.getByTitle('operator@example.com', { exact: true })).toBeVisible();
    await expect(page.getByLabel('테넌트 ID', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('앱 ID', { exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => Reflect.get(window, 'testState').loginCount)).toBe(1);
});

test('signs in with Google and shows the Google address as the sender', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: '로그아웃' }).click();

    await page.getByRole('button', { name: 'Google로 로그인' }).click();
    await expect(page.getByTitle('operator@gmail.example', { exact: true })).toBeVisible();
    await expect(page.getByText('operator@gmail.example').first()).toBeVisible();
});

test('shows the administrator approval request and copies it', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/');
    await page.getByRole('button', { name: '로그아웃' }).click();

    await page.getByRole('button', { name: '로그인이 안 되나요?' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('조직 관리자의 승인이 필요해요')).toBeVisible();
    await expect(dialog.getByText('adminconsent?client_id=client-id', { exact: false })).toBeVisible();

    await dialog.getByRole('button', { name: '요청 내용 복사' }).click();
    await expect(dialog.getByRole('button', { name: '복사했어요' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('Mail.Send');
});

test('explains missing company registration while keeping local review available', async ({ page }) => {
    await page.goto('/?unconfigured=1');
    await expect(page.getByText('이 설치본에는 로그인 정보가 없습니다.', { exact: false })).toBeVisible();

    await expect(page.getByRole('button', { name: 'Microsoft로 로그인' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Google로 로그인' })).toBeDisabled();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByRole('button', { name: /수신자 엑셀/ }).click();
    await expect(page.locator('main').getByRole('button', { name: '첨부 검수' })).toBeEnabled();
});

test('lets the user cancel an uploaded workbook, folder, and common attachment', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /수신자 엑셀/ }).click();
    await page.getByRole('button', { name: /첨부파일 폴더/ }).click();
    await page.getByRole('button', { name: '파일 추가' }).click();
    await expect(page.getByText('새로_지정.pdf', { exact: true })).toBeVisible();
    await expect(page.getByText('3명 · 다른 엑셀 선택')).toBeVisible();

    await page.getByRole('button', { name: '새로_지정.pdf 제거' }).click();
    await expect(page.getByText('새로_지정.pdf', { exact: true })).toHaveCount(0);

    await page.getByRole('button', { name: '폴더 선택 취소' }).click();
    await expect(page.getByText('모든 첨부파일이 담긴 폴더 선택')).toBeVisible();

    await page.getByRole('button', { name: '엑셀 선택 취소' }).click();
    await expect(page.getByText('.xlsx 파일 선택')).toBeVisible();
    await expect(page.getByText('엑셀을 불러오거나 첫 수신자를 추가하세요.')).toBeVisible();
});
