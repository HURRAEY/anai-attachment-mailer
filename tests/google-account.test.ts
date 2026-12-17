import { get } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountHub } from '../src/main/accounts';
import type { MailAccount } from '../src/main/accounts';
import { loadGoogleConfiguration } from '../src/main/company-configuration';
import { ApprovalRequiredError } from '../src/main/input-error';
import { GoogleAccount } from '../src/main/google-account';

const config = { clientId: 'abc-123.apps.googleusercontent.com', clientSecret: 'secret' };

afterEach(() => vi.unstubAllGlobals());

function callBack(redirectUri: string, query: Record<string, string>): Promise<number> {
    const target = new URL(redirectUri);
    target.search = new URLSearchParams(query).toString();

    return new Promise((resolve, reject) => {
        get({ hostname: '127.0.0.1', port: target.port, path: '/' + target.search, headers: { Host: target.host } }, (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
        }).once('error', reject);
    });
}

function stubGoogle(tokens: Array<{ access_token: string; expires_in: number; refresh_token?: string }>) {
    const calls: Array<{ url: string; body: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, body: String(init?.body ?? '') });
        if (url.includes('oauth2.googleapis.com/token')) return Response.json(tokens.shift());
        return Response.json({ sub: 'user-1', email: 'me@gmail.example', email_verified: true, name: '구글 사용자' });
    }));

    return calls;
}

async function signIn(account: GoogleAccount) {
    return account.signIn();
}

describe('Google 로그인 설정', () => {
    it('값이 없으면 꺼지고, 하나만 있거나 형식이 틀리면 막는다', () => {
        expect(loadGoogleConfiguration({})).toBeNull();
        expect(loadGoogleConfiguration({ MAIL_GOOGLE_CLIENT_ID: ' ' + config.clientId, MAIL_GOOGLE_CLIENT_SECRET: config.clientSecret })).toEqual(config);
        expect(() => loadGoogleConfiguration({ MAIL_GOOGLE_CLIENT_ID: config.clientId })).toThrow('MAIL_GOOGLE_CLIENT_SECRET');
        expect(() => loadGoogleConfiguration({ MAIL_GOOGLE_CLIENT_ID: 'invalid', MAIL_GOOGLE_CLIENT_SECRET: 'x' })).toThrow('MAIL_GOOGLE_CLIENT_ID');
    });
});

describe('관리자 승인 감지', () => {
    async function failWith(query: Record<string, string>) {
        const account = new GoogleAccount({
            config,
            openBrowser: async (url) => {
                const authUrl = new URL(url);
                await callBack(authUrl.searchParams.get('redirect_uri') ?? '', { state: authUrl.searchParams.get('state') ?? '', ...query });
            },
        });

        return account.signIn();
    }

    it('승인 필요 오류는 승인 안내용 오류로, 단순 취소는 일반 오류로 구분한다', async () => {
        await expect(failWith({ error: 'access_denied', error_description: 'AADSTS90094: admin consent required' })).rejects.toBeInstanceOf(ApprovalRequiredError);
        await expect(failWith({ error: 'admin_policy_enforced' })).rejects.toBeInstanceOf(ApprovalRequiredError);

        const cancelled = failWith({ error: 'access_denied' });
        await expect(cancelled).rejects.toThrow('취소됐거나');
        await expect(cancelled).rejects.not.toBeInstanceOf(ApprovalRequiredError);
    });
});

describe('GoogleAccount', () => {
    it('PKCE 로그인으로 gmail.send만 요청하고 본인 주소를 발신 계정으로 쓴다', async () => {
        const calls = stubGoogle([{ access_token: 'access-1', expires_in: 3600, refresh_token: 'refresh-1' }]);
        let authUrl = new URL('https://accounts.google.com');
        const account = new GoogleAccount({
            config,
            openBrowser: async (url) => {
                authUrl = new URL(url);
                const redirect = authUrl.searchParams.get('redirect_uri') ?? '';
                const state = authUrl.searchParams.get('state') ?? '';
                expect(await callBack(redirect, { state, code: 'auth-code' })).toBe(200);
            },
        });

        const profile = await signIn(account);

        expect(profile).toEqual({ email: 'me@gmail.example', name: '구글 사용자', provider: 'google' });
        expect(authUrl.searchParams.get('scope')).toContain('https://www.googleapis.com/auth/gmail.send');
        expect(authUrl.searchParams.get('scope')).not.toContain('gmail.readonly');
        expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
        const exchange = new URLSearchParams(calls[0]?.body);
        expect(exchange.get('code')).toBe('auth-code');
        expect(exchange.get('code_verifier')).toBeTruthy();
        expect(await account.getOwnerToken(account.requireIdentity().owner)).toBe('access-1');
    });

    it('만료 전에는 토큰을 재사용하고 만료되면 refresh token으로 갱신한다', async () => {
        const calls = stubGoogle([
            { access_token: 'access-1', expires_in: 30, refresh_token: 'refresh-1' },
            { access_token: 'access-2', expires_in: 3600 },
        ]);
        const account = new GoogleAccount({
            config,
            openBrowser: async (url) => {
                const address = new URL(url);
                await callBack(address.searchParams.get('redirect_uri') ?? '', { state: address.searchParams.get('state') ?? '', code: 'c' });
            },
        });
        await signIn(account);

        const owner = account.requireIdentity().owner;
        expect(await account.getOwnerToken(owner)).toBe('access-2');
        const refresh = new URLSearchParams(calls.filter(({ url }) => url.includes('/token'))[1]?.body);
        expect(refresh.get('grant_type')).toBe('refresh_token');
        expect(refresh.get('refresh_token')).toBe('refresh-1');
        await expect(account.getOwnerToken('other')).rejects.toThrow('다시 로그인');
    });

    it('설정이 없으면 로그인할 수 없다', async () => {
        const account = new GoogleAccount({ config: null, openBrowser: async () => undefined });

        expect(account.available).toBe(false);
        await expect(account.signIn()).rejects.toThrow('Google 로그인 정보');
    });
});

describe('AccountHub', () => {
    const fake = (email: string, provider: 'microsoft' | 'google'): MailAccount => {
        let current: { email: string; name: string; provider: typeof provider; owner: string } | null = null;
        return {
            available: true,
            get profile() { return current && { email: current.email, name: current.name, provider }; },
            getIdentity: () => current,
            requireIdentity: () => { if (!current) throw new Error('none'); return current; },
            signIn: async () => { current = { email, name: email, provider, owner: provider }; return { email, name: email, provider }; },
            cancelSignIn: () => undefined,
            clear: () => { current = null; },
            getToken: async () => provider + '-token',
            getOwnerToken: async () => provider + '-owner-token',
        };
    };

    it('한 번에 한 업체만 로그인하고 로그아웃 후 다른 업체로 바꾼다', async () => {
        const hub = new AccountHub({ microsoft: fake('a@ms.example', 'microsoft'), google: fake('b@gmail.example', 'google') });

        expect(hub.provider).toBeNull();
        await hub.signIn('google');
        expect(hub.provider).toBe('google');
        expect(await hub.getOwnerToken('google')).toBe('google-owner-token');
        await expect(hub.signIn('microsoft')).rejects.toThrow('먼저 로그아웃');

        hub.clear();
        await hub.signIn('microsoft');
        expect(hub.profile?.provider).toBe('microsoft');
    });
});
