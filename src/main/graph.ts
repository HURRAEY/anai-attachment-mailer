import { z } from 'zod';
import type { DeliveryAttachment } from './files';

export const graphBaseUrl = 'https://graph.microsoft.com/v1.0';

interface MailAttachment {
    name: string;
    mimeType: string;
    contentBytes: string;
}

export interface MailEnvelope {
    email: string;
    subject: string;
    body: string;
}

export type Submission =
    | { type: 'accepted' }
    | { type: 'failed'; note: string }
    | { type: 'auth'; note: string }
    | { type: 'unknown'; note: string }
    | { type: 'throttled'; retryAt: number };

const smallAttachmentLimit = 3_000_000;
const uploadChunkBytes = 12 * 320 * 1024;

function fileAttachment(file: MailAttachment) {
    return {
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: file.name,
        contentType: file.mimeType,
        contentBytes: file.contentBytes,
    };
}

function messageBody(mail: MailEnvelope) {
    return {
        subject: mail.subject,
        body: { contentType: 'Text', content: mail.body },
        toRecipients: [{ emailAddress: { address: mail.email } }],
    };
}

export function createGraphPayload({ mail, attachments }: { mail: MailEnvelope; attachments: MailAttachment[] }) {
    return {
        message: { ...messageBody(mail), attachments: attachments.map(fileAttachment) },
        saveToSentItems: true,
    };
}

function classify(response: Response): Submission | null {
    const status = response.status;

    if (status === 429) {
        const retryAfter = response.headers.get('Retry-After');
        const now = Date.now();
        const delay = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : NaN;
        const retryAt = Number.isFinite(delay) ? now + delay : Date.parse(retryAfter ?? '');

        return { type: 'throttled', retryAt: Math.max(now + 1000, Number.isFinite(retryAt) ? retryAt : now + 60_000) };
    }

    if (status === 401 || status === 403) {
        return { type: 'auth', note: '회사 계정 로그인 또는 발신 권한을 확인해 주세요. (HTTP ' + status + ')' };
    }

    if (status >= 400 && status < 500 && status !== 408) {
        return { type: 'failed', note: 'Microsoft 365가 발송을 거절했습니다. (HTTP ' + status + ')' };
    }

    return null;
}

const unknownStatus = (status: number): Submission => ({
    type: 'unknown',
    note: '발송 요청의 접수 여부를 확인하지 못했습니다. Outlook 보낸 편지함을 확인해 주세요. (HTTP ' + status + ')',
});

async function sendDirect({ token, mail, attachments, request }: {
    token: string;
    mail: MailEnvelope;
    attachments: DeliveryAttachment[];
    request: typeof fetch;
}): Promise<Submission> {
    const payload = createGraphPayload({
        mail,
        attachments: attachments.map(({ bytes, ...file }) => ({ ...file, contentBytes: bytes.toString('base64') })),
    });
    const response = await request(graphBaseUrl + '/me/sendMail', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    });

    if (response.status === 202) return { type: 'accepted' };

    await response.body?.cancel().catch(() => undefined);
    return classify(response) ?? unknownStatus(response.status);
}

// 3MB 이상 첨부가 있으면 초안을 만들고 업로드 세션으로 올린 뒤 보낸다.
// 초안은 send 호출 전까지 발송되지 않으므로 중간에 실패하면 초안을 지우고 실패로 처리한다.
async function sendWithUploadSession({ token, mail, attachments, request }: {
    token: string;
    mail: MailEnvelope;
    attachments: DeliveryAttachment[];
    request: typeof fetch;
}): Promise<Submission> {
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const small = attachments.filter((file) => file.bytes.length < smallAttachmentLimit);
    const large = attachments.filter((file) => file.bytes.length >= smallAttachmentLimit);

    const created = await request(graphBaseUrl + '/me/messages', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
        headers,
        body: JSON.stringify({
            ...messageBody(mail),
            attachments: small.map(({ bytes, ...file }) => fileAttachment({ ...file, contentBytes: bytes.toString('base64') })),
        }),
    });
    if (created.status !== 201) {
        await created.body?.cancel().catch(() => undefined);
        return classify(created) ?? { type: 'failed', note: '메일 초안을 만들지 못했습니다. (HTTP ' + created.status + ')' };
    }

    const messageId = z.object({ id: z.string().min(1) }).safeParse(await created.json());
    if (!messageId.success) return { type: 'failed', note: '메일 초안 정보를 확인하지 못했습니다.' };
    const draftUrl = graphBaseUrl + '/me/messages/' + encodeURIComponent(messageId.data.id);

    const discardDraft = () => request(draftUrl, { method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(15_000), headers })
        .then((response) => response.body?.cancel())
        .catch(() => undefined);

    try {
        for (const file of large) {
            const sessionResponse = await request(draftUrl + '/attachments/createUploadSession', {
                method: 'POST',
                redirect: 'error',
                signal: AbortSignal.timeout(30_000),
                headers,
                body: JSON.stringify({ AttachmentItem: { attachmentType: 'file', name: file.name, size: file.bytes.length, contentType: file.mimeType } }),
            });
            if (!sessionResponse.ok) {
                await sessionResponse.body?.cancel().catch(() => undefined);
                await discardDraft();
                return classify(sessionResponse) ?? { type: 'failed', note: file.name + ' 업로드를 시작하지 못했습니다. (HTTP ' + sessionResponse.status + ')' };
            }

            const session = z.object({ uploadUrl: z.url() }).safeParse(await sessionResponse.json());
            if (!session.success || new URL(session.data.uploadUrl).protocol !== 'https:') {
                await discardDraft();
                return { type: 'failed', note: file.name + ' 업로드 주소를 확인하지 못했습니다.' };
            }

            for (let start = 0; start < file.bytes.length; start += uploadChunkBytes) {
                const end = Math.min(start + uploadChunkBytes, file.bytes.length);
                const chunk = await request(session.data.uploadUrl, {
                    method: 'PUT',
                    redirect: 'error',
                    signal: AbortSignal.timeout(60_000),
                    headers: {
                        'Content-Length': String(end - start),
                        'Content-Range': 'bytes ' + start + '-' + (end - 1) + '/' + file.bytes.length,
                        'Content-Type': 'application/octet-stream',
                    },
                    body: new Uint8Array(file.bytes.subarray(start, end)),
                });
                await chunk.body?.cancel().catch(() => undefined);
                if (chunk.status !== 200 && chunk.status !== 201 && chunk.status !== 202) {
                    await discardDraft();
                    return { type: 'failed', note: file.name + ' 업로드에 실패했습니다. (HTTP ' + chunk.status + ')' };
                }
            }
        }
    } catch {
        await discardDraft();
        return { type: 'failed', note: '큰 첨부파일을 올리는 중 연결이 끊겼습니다. 이 수신자는 다시 보낼 수 있습니다.' };
    }

    const sent = await request(draftUrl + '/send', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
        headers: { Authorization: 'Bearer ' + token },
    });
    if (sent.status === 202) return { type: 'accepted' };

    await sent.body?.cancel().catch(() => undefined);
    return classify(sent) ?? unknownStatus(sent.status);
}

export async function submitToGraph({ token, mail, attachments, request = fetch }: {
    token: string;
    mail: MailEnvelope;
    attachments: DeliveryAttachment[];
    request?: typeof fetch;
}): Promise<Submission> {
    try {
        const needsUpload = attachments.some((file) => file.bytes.length >= smallAttachmentLimit);
        return await (needsUpload ? sendWithUploadSession : sendDirect)({ token, mail, attachments, request });
    } catch {
        return { type: 'unknown', note: '발송 중 응답이 끊겼습니다. Outlook 보낸 편지함에서 접수 여부를 확인해 주세요.' };
    }
}
