import { Resolver } from 'node:dns/promises';

export type DomainStatus = 'ok' | 'missing' | 'unknown';
export type DomainCheck = (domain: string) => Promise<DomainStatus>;

const missingCodes = new Set(['ENOTFOUND', 'ENODATA']);

function isMissing(error: unknown): boolean {
    return error instanceof Error && 'code' in error && typeof error.code === 'string' && missingCodes.has(error.code);
}

// 도메인이 메일을 받을 수 있는지만 확인한다. 사서함이 실제로 있는지는 보내 보기 전에는 알 수 없다.
// 네트워크 오류는 'unknown'으로 돌려 발송을 막지 않는다.
export const checkMailDomain: DomainCheck = async (domain) => {
    const resolver = new Resolver({ timeout: 3000, tries: 1 });

    try {
        const records = await resolver.resolveMx(domain);
        if (records.some(({ exchange }) => exchange !== '')) return 'ok';
        // RFC 7505: 교환 서버가 비어 있는 Null MX는 메일을 받지 않는다는 선언이다.
        if (records.length > 0) return 'missing';
    } catch (error) {
        if (!isMissing(error)) return 'unknown';
    }

    // MX가 없으면 메일 규칙상 주소(A, AAAA) 레코드를 대신 사용한다.
    for (const lookup of [() => resolver.resolve4(domain), () => resolver.resolve6(domain)]) {
        try {
            if ((await lookup()).length > 0) return 'ok';
        } catch (error) {
            if (!isMissing(error)) return 'unknown';
        }
    }

    return 'missing';
};
