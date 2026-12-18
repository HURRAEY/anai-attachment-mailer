import { describe, expect, it, vi } from 'vitest';
import { buildMimeMessage, gmailSendUrl, submitToGmail } from '../src/main/gmail';

const attachment = { name: '정산 "A".pdf', mimeType: 'application/pdf', bytes: Buffer.from('%PDF-sample') };

function decodeSubject(raw: string): string {
    const header = raw.match(/^Subject: ((?:.|\r\n )+)/m)?.[1] ?? '';

    return [...header.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map(([, value]) => Buffer.from(value ?? '', 'base64').toString()).join('');
}

describe('Gmail MIME 메시지', () => {
    it('한글 제목과 본문, 첨부 파일 이름을 안전하게 인코딩한다', () => {
        const subject = '12월 정산 안내드립니다 '.repeat(6).trim();
        const raw = buildMimeMessage({ mail: { email: 'a@example.com', subject, body: '안녕하세요\n본문입니다' }, attachments: [attachment] }).toString();

        expect(raw).toContain('To: a@example.com');
        expect(decodeSubject(raw)).toBe(subject);
        expect(raw.split('\r\n').every((line) => Buffer.byteLength(line) <= 998)).toBe(true);

        const body = raw.split(/\r\n\r\n/)[2] ?? '';
        expect(Buffer.from(body.split('\r\n--')[0]?.replace(/\r\n/g, '') ?? '', 'base64').toString()).toBe('안녕하세요\r\n본문입니다');
        expect(raw).toContain("filename*=UTF-8''%EC%A0%95%EC%82%B0%20%22A%22.pdf");
        expect(raw).toContain('Content-Type: application/pdf; name="');
        expect(raw).toContain(Buffer.from('%PDF-sample').toString('base64'));
        expect(raw.trimEnd().endsWith('--')).toBe(true);
    });

    it('제목과 주소의 줄바꿈으로 헤더를 추가할 수 없다', () => {
        const raw = buildMimeMessage({ mail: { email: 'a@example.com\r\nBcc: x@example.com', subject: 'Hi\r\nBcc: y@example.com', body: '본문' }, attachments: [] }).toString();

        expect(raw).not.toMatch(/^Bcc:/m);
    });
});

describe('Gmail 발송', () => {
    const mail = { email: 'a@example.com', subject: '제목', body: '본문' };
    const send = async (response: Response) => {
        const request = vi.fn(async () => response) as unknown as typeof fetch;
        return { result: await submitToGmail({ token: 't', mail, attachments: [], request }), request };
    };

    it('200이면 접수로 보고 message/rfc822로 올린다', async () => {
        const { result, request } = await send(Response.json({ id: '1' }));

        expect(result).toEqual({ type: 'accepted' });
        const [url, init] = vi.mocked(request).mock.calls[0] ?? [];
        expect(url).toBe(gmailSendUrl);
        expect((init?.headers as Record<string, string>)['Content-Type']).toBe('message/rfc822');
    });

    it('상태 코드를 재시도, 로그인, 실패로 구분한다', async () => {
        expect((await send(new Response('', { status: 429, headers: { 'Retry-After': '30' } }))).result.type).toBe('throttled');
        expect((await send(new Response('', { status: 401 }))).result.type).toBe('auth');
        expect((await send(new Response('', { status: 403 }))).result.type).toBe('auth');
        expect((await send(new Response('', { status: 400 }))).result.type).toBe('failed');
        expect((await send(new Response('', { status: 503 }))).result.type).toBe('unknown');
    });

    it('403의 원인을 읽어 API 꺼짐과 권한 미허용을 구분해 안내한다', async () => {
        const disabled = await send(Response.json({ error: { status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } }, { status: 403 }));
        expect(disabled.result).toMatchObject({ type: 'auth', note: expect.stringContaining('Gmail API가 꺼져') });

        const scope = await send(Response.json({ error: { status: 'PERMISSION_DENIED', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } }, { status: 403 }));
        expect(scope.result).toMatchObject({ type: 'auth', note: expect.stringContaining('권한이 허용되지 않았') });

        const limited = await send(Response.json({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } }, { status: 403 }));
        expect(limited.result.type).toBe('throttled');
    });

    it('연결이 끊기면 접수 여부 불명으로 처리한다', async () => {
        const request = (async () => { throw new Error('network'); }) as typeof fetch;

        expect((await submitToGmail({ token: 't', mail, attachments: [], request })).type).toBe('unknown');
    });
});
