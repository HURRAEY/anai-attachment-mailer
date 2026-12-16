import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Draft, Review, ReviewRow } from '../shared/contracts';
import { checkMailDomain } from './email-domain';
import type { DomainCheck } from './email-domain';
import { maxAttachmentTotalBytes } from './files';
import type { CheckedAttachment, FileCatalog } from './files';
import { InputError } from './input-error';

const emailSchema = z.email();

export interface ApprovedRecipient {
    id: string;
    name: string;
    email: string;
    attachments: CheckedAttachment[];
}

export interface ApprovedBatch {
    id: string;
    owner: string;
    sender: string;
    subject: string;
    body: string;
    recipients: ApprovedRecipient[];
}

export async function reviewMail({ draft, identity, catalog, checkDomain = checkMailDomain }: {
    draft: Draft;
    identity: { owner: string; email: string } | null;
    catalog: Pick<FileCatalog, 'checkAttachment'>;
    checkDomain?: DomainCheck;
}): Promise<{ review: Review; approval: ApprovedBatch | null }> {
    const issues: string[] = [];
    const sender = identity?.email ?? '';
    const subject = draft.subject.trim();
    const rows: ReviewRow[] = [];
    const recipients: ApprovedRecipient[] = [];
    const addresses = new Map<string, number>();
    const attachmentUse = new Map<string, { name: string; rowIds: Set<string> }>();
    const checks = new Map<string, Promise<CheckedAttachment>>();

    if (!subject || /[\r\n]/.test(subject)) issues.push('제목을 한 줄로 입력해 주세요.');
    if (!draft.body.trim()) issues.push('본문을 입력해 주세요.');
    if (draft.recipients.length === 0) issues.push('수신자를 한 명 이상 추가해 주세요.');
    if (!identity) issues.push('Microsoft 계정으로 로그인한 뒤 다시 검수하면 발송할 수 있습니다.');

    // 공통 첨부는 모든 수신자에게 붙는다. 파일을 읽지 못하면 전체 발송을 막는다.
    const commonAttachments: CheckedAttachment[] = [];
    const commonPaths = new Set<string>();
    for (const attachment of draft.commonAttachments ?? []) {
        try {
            const checked = await catalog.checkAttachment({ attachment, folderId: draft.folderId });
            const path = checked.path.normalize('NFC').toLowerCase();
            if (commonPaths.has(path)) continue;

            commonPaths.add(path);
            commonAttachments.push(checked);
        } catch (error) {
            issues.push(error instanceof InputError ? '공통 첨부: ' + error.message : '공통 첨부를 읽지 못했습니다. ' + attachment.name);
        }
    }

    for (const { email } of draft.recipients) {
        const address = email.trim().toLowerCase();
        addresses.set(address, (addresses.get(address) ?? 0) + 1);
    }

    const domains = [...new Set([...addresses.keys()].filter((address) => emailSchema.safeParse(address).success).map((address) => address.split('@')[1]!))];
    const domainStatus = new Map(await Promise.all(domains.map(async (domain) => [domain, await checkDomain(domain)] as const)));

    for (const row of draft.recipients) {
        const email = row.email.trim().toLowerCase();
        const errors: string[] = [];
        const attachments: CheckedAttachment[] = [];
        const paths = new Set<string>();

        if (!emailSchema.safeParse(email).success) errors.push('이메일 주소 형식을 확인해 주세요.');
        else if (domainStatus.get(email.split('@')[1]!) === 'missing') errors.push('메일을 받을 수 없는 도메인입니다. 주소 오타를 확인해 주세요.');
        if (email && (addresses.get(email) ?? 0) > 1) errors.push('중복 수신자입니다.');

        for (const attachment of row.attachments) {
            const key = attachment.token ?? attachment.name.normalize('NFC').toLowerCase();
            let check = checks.get(key);
            if (!check) {
                check = catalog.checkAttachment({ attachment, folderId: draft.folderId });
                checks.set(key, check);
            }

            try {
                const checked = await check;
                const path = checked.path.normalize('NFC').toLowerCase();
                if (paths.has(path)) {
                    errors.push(checked.name + ' 파일이 같은 메일에 중복으로 지정됐습니다.');
                    continue;
                }

                paths.add(path);
                attachments.push(checked);
                const usage = attachmentUse.get(checked.hash) ?? { name: checked.name, rowIds: new Set<string>() };
                usage.rowIds.add(row.id);
                attachmentUse.set(checked.hash, usage);
            } catch (error) {
                errors.push(error instanceof InputError ? error.message : '첨부를 읽지 못했습니다. ' + attachment.name);
            }
        }

        for (const common of commonAttachments) {
            const path = common.path.normalize('NFC').toLowerCase();
            if (paths.has(path)) continue;

            paths.add(path);
            attachments.push(common);
        }

        if (attachments.reduce((sum, file) => sum + file.size, 0) > maxAttachmentTotalBytes) {
            errors.push('용량 초과: 첨부 합계가 18 MB를 넘습니다. 이 수신자는 제외하거나 파일을 바꿔 주세요.');
        }

        rows.push({
            id: row.id,
            files: attachments.map(({ name, size, token }) => ({ name, size, token })),
            issues: errors,
        });
        recipients.push({ id: row.id, name: row.name.trim(), email, attachments });
    }

    const sharedFiles = [...new Set([...attachmentUse.values()].filter(({ rowIds }) => rowIds.size > 1).map(({ name }) => name))];
    const id = issues.length === 0 && rows.every((row) => row.issues.length === 0) ? randomUUID() : null;
    const approval = id && identity ? { id, owner: identity.owner, sender, subject, body: draft.body, recipients } : null;

    return { review: { id, sender, rows, issues, sharedFiles }, approval };
}
