import { randomBytes, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { ApprovalRequiredError, InputError } from './input-error';

const loginWindowMs = 5 * 60_000;

// 조직 관리자 승인이 필요할 때 Microsoft와 Google이 돌려보내는 오류 표시다.
const approvalSignals = ['AADSTS65001', 'AADSTS90094', 'consent_required', 'admin_policy_enforced'];

function requiresApproval(error: string | null, description: string | null): boolean {
    const text = (error ?? '') + ' ' + (description ?? '');
    return approvalSignals.some((signal) => text.includes(signal));
}

interface AuthorizationUrlRequest {
    scopes: string[];
    redirectUri: string;
    state: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    loginHint?: string;
    prompt?: string;
}

interface TokenRequest {
    scopes: string[];
    redirectUri: string;
    code: string;
    codeVerifier: string;
}

// MSAL의 PublicClientApplication과 Google 어댑터가 함께 쓰는 최소 인터페이스다.
export interface AuthorizationCodeClient<Result> {
    getAuthCodeUrl(request: AuthorizationUrlRequest): Promise<string>;
    acquireTokenByCode(request: TokenRequest): Promise<Result>;
}

export async function acquireDesktopToken<Result>({ client, scopes, openBrowser, signal, loginHint }: {
    client: AuthorizationCodeClient<Result>;
    scopes: string[];
    openBrowser: (url: string) => Promise<void>;
    signal: AbortSignal;
    loginHint?: string;
}) {
    const state = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(48).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
    const callback = Promise.withResolvers<string>();
    void callback.promise.catch(() => undefined);
    let redirectUri = '';

    const server = createServer((request, response) => {
        const redirect = new URL(redirectUri);
        let incoming: URL;
        try {
            incoming = new URL(request.url ?? '/', redirect);
        } catch {
            response.writeHead(400).end();
            return;
        }
        if (request.method !== 'GET' || request.headers.host !== redirect.host || incoming.origin !== redirect.origin || incoming.pathname !== '/') {
            response.writeHead(404).end();
            return;
        }

        if (incoming.searchParams.get('state') !== state) {
            response.writeHead(400, { 'Cache-Control': 'no-store' }).end();
            return;
        }

        const code = incoming.searchParams.get('code');
        response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(code ? '첨부 메일 발송기로 돌아가 주세요.' : '계정 연결을 완료하지 못했습니다. 첨부 메일 발송기로 돌아가 주세요.');

        if (code) callback.resolve(code);
        else if (requiresApproval(incoming.searchParams.get('error'), incoming.searchParams.get('error_description'))) {
            callback.reject(new ApprovalRequiredError('조직 관리자의 승인이 필요합니다.'));
        } else callback.reject(new InputError('계정 인증이 취소됐거나 조직 정책으로 제한됐습니다.'));
    });

    const ended = () => callback.reject(new InputError('로그인을 취소했습니다.'));
    signal.addEventListener('abort', ended, { once: true });
    const expiration = setTimeout(() => callback.reject(new InputError('로그인 시간이 지났습니다. 다시 시도해 주세요.')), loginWindowMs);

    try {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => {
                const address = server.address();
                if (!address || typeof address === 'string') {
                    reject(new InputError('로그인 응답을 받을 포트를 열지 못했습니다.'));
                    return;
                }

                redirectUri = 'http://localhost:' + address.port;
                resolve();
            });
        });
        if (signal.aborted) ended();

        const open = async () => {
            const url = await client.getAuthCodeUrl({
                scopes, redirectUri, state, codeChallenge, codeChallengeMethod: 'S256',
                ...(loginHint ? { loginHint } : { prompt: 'select_account' }),
            });
            if (!signal.aborted && server.listening) await openBrowser(url);
        };

        const [, code] = await Promise.all([open(), callback.promise]);
        if (signal.aborted) throw new InputError('로그인을 취소했습니다.');

        return await client.acquireTokenByCode({ scopes, redirectUri, code, codeVerifier });
    } finally {
        signal.removeEventListener('abort', ended);
        clearTimeout(expiration);
        server.close();
    }
}
