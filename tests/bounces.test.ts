import { describe, expect, it } from 'vitest';
import { findBouncedAddresses } from '../src/main/bounces';

function inbox(pages: unknown[][], junk: unknown[] = []): { request: typeof fetch; urls: string[] } {
    const urls: string[] = [];
    const request = (async (input: string | URL | Request) => {
        const url = String(input);
        urls.push(url);
        if (url.includes('/junkemail/')) return Response.json({ value: junk });

        const index = url.includes('/next') ? Number(url.split('/next')[1]) : 0;
        const next = index + 1 < pages.length ? 'https://graph.microsoft.com/v1.0/next' + (index + 1) : undefined;

        return Response.json({ value: pages[index], '@odata.nextLink': next });
    }) as typeof fetch;

    return { request, urls };
}

describe('반송 알림 찾기', () => {
    it('반송 메일에 언급된 수신자만 실패로 돌려주고 일반 메일은 무시한다', async () => {
        const { request, urls } = inbox([[
            { subject: 'Undeliverable: 안내', bodyPreview: 'Delivery has failed to these recipients: Bad@Example.com', from: { emailAddress: { address: 'postmaster@example.com' } } },
            { subject: '답장: 안내', bodyPreview: 'good@example.com 감사합니다', from: { emailAddress: { address: 'good@example.com' } } },
        ]]);
        const bounced = await findBouncedAddresses({ token: 't', since: '2026-12-16T00:00:00Z', emails: ['bad@example.com', 'good@example.com'], request });

        expect([...bounced]).toEqual(['bad@example.com']);
        const first = new URL(urls[0] ?? '');
        expect(first.pathname).toContain('/me/mailFolders/inbox/messages');
        expect(first.searchParams.get('$filter')).toBe('receivedDateTime ge 2026-12-16T00:00:00.000Z');
    });

    it('한국어 배달 실패 제목과 다음 페이지도 확인한다', async () => {
        const { request } = inbox([
            [{ subject: '일반 메일', bodyPreview: '', from: { emailAddress: { address: 'a@b.com' } } }],
            [{ subject: '배달 못함: 안내', bodyPreview: 'late@example.com 받는 사람을 찾을 수 없습니다', from: { emailAddress: { address: 'someone@example.com' } } }],
        ]);
        const bounced = await findBouncedAddresses({ token: 't', since: '2026-12-16T00:00:00Z', emails: ['late@example.com'], request });

        expect([...bounced]).toEqual(['late@example.com']);
    });

    it('정크 메일함에 들어온 반송 알림도 찾는다', async () => {
        const { request } = inbox([[]], [
            { subject: 'Undeliverable: 안내', bodyPreview: 'junk@example.com could not be delivered', from: { emailAddress: { address: 'postmaster@outlook.com' } } },
        ]);
        const bounced = await findBouncedAddresses({ token: 't', since: '2026-12-16T00:00:00Z', emails: ['junk@example.com'], request });

        expect([...bounced]).toEqual(['junk@example.com']);
    });

    it('받은편지함을 읽지 못하면 실패로 알린다', async () => {
        const request = (async () => new Response('', { status: 403 })) as typeof fetch;

        await expect(findBouncedAddresses({ token: 't', since: '2026-12-16T00:00:00Z', emails: ['a@b.com'], request })).rejects.toThrow('HTTP 403');
    });
});
