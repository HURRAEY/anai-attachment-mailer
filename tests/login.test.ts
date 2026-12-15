import { createHash } from 'node:crypto';
import { get } from 'node:http';
import type { AuthenticationResult, PublicClientApplication } from '@azure/msal-node';
import { expect, it, vi } from 'vitest';
import { acquireDesktopToken } from '../src/main/desktop-login';

type Client = Pick<PublicClientApplication, 'getAuthCodeUrl' | 'acquireTokenByCode'>;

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

it('accepts the matching loopback callback and gives the original PKCE verifier to MSAL', async () => {
    const fakeResult = { accessToken: 'test-token' } as AuthenticationResult;
    const client: Client = {
        getAuthCodeUrl: vi.fn(async (request) => {
            const url = new URL('https://login.microsoftonline.com/example/oauth2/v2.0/authorize');
            url.searchParams.set('state', request.state ?? '');
            url.searchParams.set('redirect_uri', request.redirectUri);
            return url.href;
        }),
        acquireTokenByCode: vi.fn(async () => fakeResult),
    };

    const result = await acquireDesktopToken({
        client,
        scopes: ['User.Read', 'Mail.Send'],
        signal: new AbortController().signal,
        openBrowser: async (url) => {
            const address = new URL(url);
            const redirect = address.searchParams.get('redirect_uri') ?? '';
            const state = address.searchParams.get('state') ?? '';

            expect(await callBack(redirect, { state: 'other-request', code: 'unexpected' })).toBe(400);
            expect(await callBack(redirect, { state, code: 'expected' })).toBe(200);
        },
    });

    expect(result).toBe(fakeResult);
    const authRequest = vi.mocked(client.getAuthCodeUrl).mock.calls[0]?.[0];
    const tokenRequest = vi.mocked(client.acquireTokenByCode).mock.calls[0]?.[0];
    expect(tokenRequest?.code).toBe('expected');
    expect(tokenRequest?.redirectUri).toBe(authRequest?.redirectUri);
    expect(createHash('sha256').update(tokenRequest?.codeVerifier ?? '').digest('base64url')).toBe(authRequest?.codeChallenge);
});

it('closes the pending login on cancellation without an authorization code exchange', async () => {
    const controller = new AbortController();
    const client: Client = {
        getAuthCodeUrl: vi.fn(async () => 'https://login.microsoftonline.com/example'),
        acquireTokenByCode: vi.fn(),
    };

    await expect(acquireDesktopToken({
        client,
        scopes: ['Mail.Send'],
        signal: controller.signal,
        openBrowser: async () => controller.abort(),
    })).rejects.toThrow('로그인을 취소했습니다');
    expect(client.acquireTokenByCode).not.toHaveBeenCalled();
});
