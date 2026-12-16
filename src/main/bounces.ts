import { z } from 'zod';
import { graphBaseUrl } from './graph';

const folders = ['inbox', 'junkemail'];
const pageSize = 50;
const maxPages = 6;

const bounceSender = /postmaster|mailer-daemon|microsoftexchange/i;
const bounceSubject = /undeliverable|delivery status notification|delivery has failed|returned mail|배달 ?(못|실패)|전달(하지)? ?못|전달할 수 없|수신 ?불가/i;

const pageSchema = z.object({
    value: z.array(z.object({
        subject: z.string().nullish(),
        bodyPreview: z.string().nullish(),
        from: z.object({ emailAddress: z.object({ address: z.string().nullish() }).nullish() }).nullish(),
    })),
    '@odata.nextLink': z.string().optional(),
});

// 받은편지함에서 since 이후에 도착한 반송(배달 실패) 알림을 찾아,
// 그중 emails에 포함된 수신자 주소가 언급된 건의 주소를 소문자로 돌려준다.
export async function findBouncedAddresses({ token, since, emails, request = fetch }: {
    token: string;
    since: string;
    emails: string[];
    request?: typeof fetch;
}): Promise<Set<string>> {
    const bounced = new Set<string>();
    const wanted = emails.map((email) => email.toLowerCase());
    const query = new URLSearchParams({
        $filter: 'receivedDateTime ge ' + new Date(since).toISOString(),
        $select: 'subject,bodyPreview,from',
        $top: String(pageSize),
    });

    for (const folder of folders) {
        await collect(graphBaseUrl + '/me/mailFolders/' + folder + '/messages?' + query);
    }

    return bounced;

    async function collect(first: string): Promise<void> {
        let url: string | undefined = first;

        for (let page = 0; url && page < maxPages; page++) {
            const response: Response = await request(url, {
                redirect: 'error',
                signal: AbortSignal.timeout(30_000),
                headers: { Authorization: 'Bearer ' + token },
            });
            if (!response.ok) {
                await response.body?.cancel().catch(() => undefined);
                throw new Error('받은편지함을 읽지 못했습니다. (HTTP ' + response.status + ')');
            }

            const { value, '@odata.nextLink': next } = pageSchema.parse(await response.json());
            for (const message of value) {
                const sender = message.from?.emailAddress?.address ?? '';
                const subject = message.subject ?? '';
                if (!bounceSender.test(sender) && !bounceSubject.test(subject)) continue;

                const text = (subject + ' ' + (message.bodyPreview ?? '')).toLowerCase();
                for (const email of wanted) if (text.includes(email)) bounced.add(email);
            }

            url = next;
        }
    }
}
