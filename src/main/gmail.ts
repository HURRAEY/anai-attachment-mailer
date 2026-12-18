import { randomBytes } from 'node:crypto';
import type { DeliveryAttachment } from './files';
import type { MailEnvelope, Submission } from './graph';

export const gmailSendUrl = 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media';

const encodedWordBytes = 45;

function singleLine(value: string): string {
    return value.replace(/[\r\n]+/g, ' ').trim();
}

function wrapBase64(bytes: Buffer): string {
    return (bytes.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');
}

// 비 ASCII 제목은 RFC 2047 인코딩 단어로 나눠 쓴다. 한 단어당 UTF-8 45바이트 이하로 자른다.
function encodeHeaderText(value: string): string {
    const text = singleLine(value);
    if (/^[\x20-\x7e]*$/.test(text)) return text;

    const words: string[] = [];
    let current = '';
    for (const char of text) {
        if (Buffer.byteLength(current + char) > encodedWordBytes) {
            words.push(current);
            current = '';
        }
        current += char;
    }
    if (current) words.push(current);

    return words.map((word) => '=?UTF-8?B?' + Buffer.from(word).toString('base64') + '?=').join('\r\n ');
}

function encodeFileName(name: string): string {
    const clean = singleLine(name);
    const fallback = clean.replace(/[^\x20-\x7e]|["\\]/g, '_');

    return 'filename="' + fallback + '"; filename*=UTF-8\'\'' + encodeURIComponent(clean).replace(/['()*]/g, (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase());
}

export function buildMimeMessage({ mail, attachments }: { mail: MailEnvelope; attachments: DeliveryAttachment[] }): Buffer {
    const boundary = '=_mailer_' + randomBytes(16).toString('hex');
    const lines: string[] = [
        'To: ' + singleLine(mail.email),
        'Subject: ' + encodeHeaderText(mail.subject),
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="' + boundary + '"',
        '',
        '--' + boundary,
        'Content-Type: text/plain; charset="UTF-8"',
        'Content-Transfer-Encoding: base64',
        '',
        wrapBase64(Buffer.from(mail.body.replace(/\r?\n/g, '\r\n'))),
    ];

    for (const file of attachments) {
        lines.push(
            '--' + boundary,
            'Content-Type: ' + singleLine(file.mimeType) + '; name="' + singleLine(file.name).replace(/[^\x20-\x7e]|["\\]/g, '_') + '"',
            'Content-Disposition: attachment; ' + encodeFileName(file.name),
            'Content-Transfer-Encoding: base64',
            '',
            wrapBase64(file.bytes),
        );
    }

    lines.push('--' + boundary + '--', '');

    return Buffer.from(lines.join('\r\n'));
}

// Google 오류 본문에서 원인 표시(reason, status)를 모은다. 형식이 달라도 읽지 못하면 빈 문자열이다.
async function readErrorReasons(response: Response): Promise<string> {
    try {
        const text = (await response.text()).slice(0, 8192);
        const reasons = [...text.matchAll(/"(?:reason|status)"\s*:\s*"([^"]+)"/g)].map((match) => match[1]);

        return reasons.join(' ');
    } catch {
        return '';
    }
}

function classify(response: Response, reasons: string): Submission {
    const status = response.status;

    if (status === 429) {
        const retryAfter = response.headers.get('Retry-After');
        const delay = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : 60_000;
        return { type: 'throttled', retryAt: Date.now() + Math.max(1000, delay) };
    }

    if (/rateLimitExceeded|userRateLimitExceeded/i.test(reasons)) {
        return { type: 'throttled', retryAt: Date.now() + 60_000 };
    }

    if (/SERVICE_DISABLED|accessNotConfigured/i.test(reasons)) {
        return { type: 'auth', note: 'Google Cloud 프로젝트에서 Gmail API가 꺼져 있습니다. 배포 담당자에게 Gmail API 사용 설정을 요청해 주세요.' };
    }

    if (/ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficientPermissions/i.test(reasons)) {
        return { type: 'auth', note: '로그인할 때 메일 발송 권한이 허용되지 않았습니다. 로그아웃한 뒤 다시 로그인해 권한을 모두 허용해 주세요.' };
    }

    if (status === 401 || status === 403) {
        return { type: 'auth', note: 'Google 로그인 또는 Gmail 발송 권한을 확인해 주세요. (HTTP ' + status + ')' };
    }

    if (status >= 400 && status < 500 && status !== 408) {
        return { type: 'failed', note: 'Gmail이 발송을 거절했습니다. (HTTP ' + status + ')' };
    }

    return { type: 'unknown', note: '발송 요청의 접수 여부를 확인하지 못했습니다. Gmail 보낸편지함을 확인해 주세요. (HTTP ' + status + ')' };
}

export async function submitToGmail({ token, mail, attachments, request = fetch }: {
    token: string;
    mail: MailEnvelope;
    attachments: DeliveryAttachment[];
    request?: typeof fetch;
}): Promise<Submission> {
    try {
        const response = await request(gmailSendUrl, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(60_000),
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'message/rfc822' },
            body: new Uint8Array(buildMimeMessage({ mail, attachments })),
        });
        if (response.ok) {
            await response.body?.cancel().catch(() => undefined);
            return { type: 'accepted' };
        }

        return classify(response, await readErrorReasons(response));
    } catch {
        return { type: 'unknown', note: '발송 중 응답이 끊겼습니다. Gmail 보낸편지함에서 접수 여부를 확인해 주세요.' };
    }
}
