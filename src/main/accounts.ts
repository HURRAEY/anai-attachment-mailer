import type { Account, Provider } from '../shared/contracts';
import { InputError } from './input-error';
import type { Identity } from './microsoft-account';
import type { ApprovedBatch } from './review';

export interface MailAccount {
    readonly available: boolean;
    readonly profile: Account | null;
    getIdentity(): Identity | null;
    requireIdentity(): Identity;
    signIn(): Promise<Account>;
    cancelSignIn(): void;
    clear(): void;
    getToken(batch: ApprovedBatch): Promise<string>;
    getOwnerToken(owner: string): Promise<string>;
}

// 로그인한 업체(Microsoft 또는 Google) 하나를 현재 계정으로 두고 같은 인터페이스로 전달한다.
export class AccountHub {
    private active: Provider | null = null;
    private readonly accounts: Record<Provider, MailAccount>;

    constructor(accounts: Record<Provider, MailAccount>) {
        this.accounts = accounts;
    }

    get provider(): Provider | null {
        return this.active;
    }

    get availability(): Record<Provider, boolean> {
        return { microsoft: this.accounts.microsoft.available, google: this.accounts.google.available };
    }

    get profile(): Account | null {
        return this.active ? this.accounts[this.active].profile : null;
    }

    private current(): MailAccount {
        if (!this.active) throw new InputError('로그인한 뒤 다시 시도해 주세요.');
        return this.accounts[this.active];
    }

    getIdentity(): Identity | null {
        return this.active ? this.accounts[this.active].getIdentity() : null;
    }

    requireIdentity(): Identity {
        return this.current().requireIdentity();
    }

    async signIn(provider: Provider): Promise<Account> {
        if (this.active) throw new InputError('이미 로그인돼 있습니다. 다른 계정을 쓰려면 먼저 로그아웃해 주세요.');

        const profile = await this.accounts[provider].signIn();
        this.active = provider;

        return profile;
    }

    cancelSignIn(): void {
        this.accounts.microsoft.cancelSignIn();
        this.accounts.google.cancelSignIn();
    }

    clear(): void {
        if (!this.active) return;

        this.accounts[this.active].clear();
        this.active = null;
    }

    getToken(batch: ApprovedBatch): Promise<string> {
        return this.current().getToken(batch);
    }

    getOwnerToken(owner: string): Promise<string> {
        return this.current().getOwnerToken(owner);
    }
}
