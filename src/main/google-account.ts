import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Account, GoogleConfiguration } from '../shared/contracts';
import { acquireDesktopToken } from './desktop-login';
import type { AuthorizationCodeClient } from './desktop-login';
import { InputError } from './input-error';
import type { Identity } from './microsoft-account';
import type { ApprovedBatch } from './review';

// gmail.send 하나만 요청한다. 앱은 Gmail 메일을 읽지 않는다.
const scopes = ['openid', 'email', 'profile', 'https://www.googleapis.com/auth/gmail.send'];
const authorizationUrl = 'https://accounts.google.com/o/oauth2/v2/auth';
const tokenUrl = 'https://oauth2.googleapis.com/token';
const userInfoUrl = 'https://openidconnect.googleapis.com/v1/userinfo';
const expirySkewMs = 60_000;

const tokenSchema = z.object({
    access_token: z.string().min(1),
    expires_in: z.number().positive(),
    refresh_token: z.string().min(1).optional(),
});
const userSchema = z.object({
    sub: z.string().min(1),
    email: z.email(),
    email_verified: z.boolean().optional(),
    name: z.string().nullish(),
});

interface Session {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
}

export class GoogleAccount {
    private readonly configuration: GoogleConfiguration | null;
    private readonly openBrowser: (url: string) => Promise<void>;
    private session: Session | null = null;
    private identity: Identity | null = null;
    private login: AbortController | null = null;

    constructor({ config, openBrowser }: { config: GoogleConfiguration | null; openBrowser: (url: string) => Promise<void> }) {
        this.configuration = config;
        this.openBrowser = openBrowser;
    }

    get available(): boolean {
        return this.configuration !== null;
    }

    get profile(): Account | null {
        const identity = this.identity;
        return identity ? { email: identity.email, name: identity.name, provider: 'google' } : null;
    }

    clear(): void {
        if (this.login) throw new InputError('진행 중인 로그인을 마쳐 주세요.');
        this.session = null;
        this.identity = null;
    }

    cancelSignIn(): void {
        this.login?.abort();
    }

    getIdentity(): Identity | null {
        return this.identity;
    }

    requireIdentity(): Identity {
        if (!this.identity) throw new InputError('Google 계정으로 먼저 로그인해 주세요.');
        return this.identity;
    }

    private async requestToken(config: GoogleConfiguration, form: Record<string, string>, signal: AbortSignal) {
        const response = await fetch(tokenUrl, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...form }),
        });
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new InputError('Google 로그인 정보를 확인하지 못했습니다. (HTTP ' + response.status + ')');
        }

        return tokenSchema.parse(await response.json());
    }

    async signIn(): Promise<Account> {
        if (this.login) throw new InputError('로그인 창에서 Google 계정 연결을 마쳐 주세요.');

        const config = this.configuration;
        if (!config) throw new InputError('이 설치본에는 Google 로그인 정보가 없습니다.');

        const login = new AbortController();
        this.login = login;
        try {
            const client: AuthorizationCodeClient<Session> = {
                getAuthCodeUrl: async ({ redirectUri, state, codeChallenge, codeChallengeMethod }) => {
                    const url = new URL(authorizationUrl);
                    url.search = new URLSearchParams({
                        client_id: config.clientId,
                        redirect_uri: redirectUri,
                        response_type: 'code',
                        scope: scopes.join(' '),
                        state,
                        code_challenge: codeChallenge,
                        code_challenge_method: codeChallengeMethod,
                        access_type: 'offline',
                        prompt: 'select_account consent',
                    }).toString();

                    return url.href;
                },
                acquireTokenByCode: async ({ redirectUri, code, codeVerifier }) => {
                    const token = await this.requestToken(config, {
                        grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: codeVerifier,
                    }, login.signal);
                    if (!token.refresh_token) throw new InputError('Google이 로그인 유지 정보를 주지 않았습니다. 다시 로그인해 주세요.');

                    return { accessToken: token.access_token, refreshToken: token.refresh_token, expiresAt: Date.now() + token.expires_in * 1000 };
                },
            };
            const session = await acquireDesktopToken({ client, scopes, openBrowser: this.openBrowser, signal: login.signal });
            if (login.signal.aborted) throw new InputError('로그인을 취소했습니다.');

            const response = await fetch(userInfoUrl, {
                headers: { Authorization: 'Bearer ' + session.accessToken },
                redirect: 'error',
                signal: AbortSignal.any([login.signal, AbortSignal.timeout(15_000)]),
            });
            if (!response.ok) throw new InputError('Google 계정 주소를 확인하지 못했습니다. (HTTP ' + response.status + ')');

            const user = userSchema.parse(await response.json());
            if (user.email_verified === false) throw new InputError('확인되지 않은 Google 메일 주소입니다.');
            if (login.signal.aborted) throw new InputError('로그인을 취소했습니다.');

            this.session = session;
            this.identity = {
                owner: createHash('sha256').update('google:' + user.sub).digest('hex'),
                email: user.email,
                name: user.name ?? user.email,
                provider: 'google',
            };

            return { email: user.email, name: this.identity.name, provider: 'google' };
        } catch (error) {
            if (login.signal.aborted) throw new InputError('로그인을 취소했습니다.');
            if (error instanceof InputError) throw error;
            throw new InputError('Google 로그인에 실패했습니다. 브라우저의 인증 결과와 Google 앱 설정을 확인해 주세요.');
        } finally {
            this.login = null;
        }
    }

    async getToken(batch: ApprovedBatch): Promise<string> {
        const identity = this.requireIdentity();
        if (identity.owner !== batch.owner) throw new InputError('이 작업을 승인한 계정으로 다시 로그인해 주세요.');
        if (identity.email.toLowerCase() !== batch.sender.toLowerCase()) {
            throw new InputError('발신 주소가 바뀌었습니다. 남은 행은 새로 검수해 주세요.');
        }

        return this.accessToken();
    }

    async getOwnerToken(owner: string): Promise<string> {
        if (this.requireIdentity().owner !== owner) throw new InputError('이 작업을 만든 계정으로 다시 로그인해 주세요.');

        return this.accessToken();
    }

    private async accessToken(): Promise<string> {
        const { session, configuration } = this;
        if (!session || !configuration) throw new InputError('Google 계정으로 먼저 로그인해 주세요.');
        if (session.expiresAt - expirySkewMs > Date.now()) return session.accessToken;

        try {
            const token = await this.requestToken(configuration, { grant_type: 'refresh_token', refresh_token: session.refreshToken }, new AbortController().signal);
            this.session = {
                accessToken: token.access_token,
                refreshToken: token.refresh_token ?? session.refreshToken,
                expiresAt: Date.now() + token.expires_in * 1000,
            };

            return token.access_token;
        } catch {
            throw new InputError('Google 계정 세션이 만료됐습니다. 다시 로그인해 주세요.');
        }
    }
}
