import { createHash } from 'node:crypto';
import { PublicClientApplication } from '@azure/msal-node';
import type { AccountInfo } from '@azure/msal-node';
import { z } from 'zod';
import type { Account, Configuration } from '../shared/contracts';
import { acquireDesktopToken } from './desktop-login';
import { graphBaseUrl } from './graph';
import { InputError } from './input-error';
import type { ApprovedBatch } from './review';

// Mail.ReadWrite는 3MB 이상 첨부용 초안과, 발송 후 자동 반송 알림 조회에만 쓴다. 앱은 메일을 지우거나 수정하지 않는다.
const scopes = ['User.Read', 'Mail.Send', 'Mail.ReadWrite'];
const profileSchema = z.object({
    displayName: z.string().nullish(),
    mail: z.email().nullish(),
    userPrincipalName: z.email().nullish(),
});

export interface Identity extends Account {
    owner: string;
}

export class MicrosoftAccount {
    private readonly configuration: Configuration | null;
    private readonly openBrowser: (url: string) => Promise<void>;
    private client: PublicClientApplication | null = null;
    private account: AccountInfo | null = null;
    private identity: Identity | null = null;
    private login: AbortController | null = null;

    constructor({ config, openBrowser }: { config: Configuration | null; openBrowser: (url: string) => Promise<void> }) {
        this.configuration = config;
        this.openBrowser = openBrowser;
    }

    get available(): boolean {
        return this.configuration !== null;
    }

    get profile(): Account | null {
        const identity = this.identity;
        return identity ? { email: identity.email, name: identity.name, provider: 'microsoft' } : null;
    }

    clear(): void {
        if (this.login) throw new InputError('진행 중인 로그인을 마쳐 주세요.');
        this.account = null;
        this.identity = null;
        this.client = null;
    }

    cancelSignIn(): void {
        this.login?.abort();
    }

    getIdentity(): Identity | null {
        return this.identity;
    }

    requireIdentity(): Identity {
        if (!this.identity) throw new InputError('계정으로 먼저 로그인해 주세요.');
        return this.identity;
    }

    async signIn(): Promise<Account> {
        if (this.login) throw new InputError('로그인 창에서 계정 연결을 마쳐 주세요.');

        const config = this.configuration;
        if (!config) throw new InputError('이 설치본에는 Microsoft 로그인 정보가 없습니다. 배포 담당자에게 로그인 설정이 포함된 설치본을 요청해 주세요.');
        const client = this.client ?? new PublicClientApplication({
            auth: { clientId: config.clientId, authority: 'https://login.microsoftonline.com/common' },
        });

        const login = new AbortController();
        this.login = login;
        try {
            const result = await acquireDesktopToken({
                client,
                scopes,
                openBrowser: this.openBrowser,
                signal: login.signal,
            });
            if (login.signal.aborted) throw new InputError('계정 로그인을 취소했습니다.');

            const account = result.account;
            if (!account) throw new InputError('Microsoft 계정 정보를 확인하지 못했습니다. 다시 로그인해 주세요.');

            const response = await fetch(graphBaseUrl + '/me?$select=displayName,mail,userPrincipalName', {
                headers: { Authorization: 'Bearer ' + result.accessToken },
                redirect: 'error',
                signal: AbortSignal.any([login.signal, AbortSignal.timeout(15_000)]),
            });
            if (!response.ok) throw new InputError('Microsoft 계정 메일 주소를 확인하지 못했습니다. (HTTP ' + response.status + ')');

            const profile = profileSchema.parse(await response.json());
            const email = profile.mail ?? profile.userPrincipalName;
            if (!email) throw new InputError('Microsoft 365에서 발신 주소를 확인하지 못했습니다.');

            if (login.signal.aborted) throw new InputError('계정 로그인을 취소했습니다.');

            this.client = client;
            this.account = account;
            this.identity = {
                owner: createHash('sha256').update(account.homeAccountId + ':' + account.tenantId).digest('hex'),
                email,
                name: profile.displayName ?? email,
                provider: 'microsoft',
            };

            return { email, name: this.identity.name, provider: 'microsoft' };
        } catch (error) {
            if (login.signal.aborted) throw new InputError('계정 로그인을 취소했습니다.');
            if (error instanceof InputError) throw error;
            throw new InputError('계정 로그인에 실패했습니다. 브라우저의 인증 결과와 앱 등록 설정을 확인해 주세요.');
        } finally {
            this.login = null;
        }
    }

    async getToken(batch: ApprovedBatch): Promise<string> {
        const identity = this.requireIdentity();
        if (identity.owner !== batch.owner || !this.account || !this.client) {
            throw new InputError('이 작업을 승인한 계정으로 다시 로그인해 주세요.');
        }

        if (identity.email.toLowerCase() !== batch.sender.toLowerCase()) {
            throw new InputError('발신 주소가 바뀌었습니다. 남은 행은 새로 검수해 주세요.');
        }

        return this.acquireToken();
    }

    // 발송 승인본 없이 로그인한 계정의 토큰만 필요할 때(반송 확인) 사용한다.
    async getOwnerToken(owner: string): Promise<string> {
        if (this.requireIdentity().owner !== owner) throw new InputError('이 작업을 만든 계정으로 다시 로그인해 주세요.');

        return this.acquireToken();
    }

    private async acquireToken(): Promise<string> {
        if (!this.account || !this.client) throw new InputError('Microsoft 계정으로 먼저 로그인해 주세요.');

        try {
            const result = await this.client.acquireTokenSilent({
                account: this.account,
                scopes,
            });

            return result.accessToken;
        } catch {
            throw new InputError('Microsoft 계정 세션이 만료됐습니다. 다시 로그인해 주세요.');
        }
    }
}
