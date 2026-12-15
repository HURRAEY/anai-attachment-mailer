import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadCompanyConfiguration } from '../src/main/company-configuration';

const clientId = randomUUID();

it('needs only the public client ID, never a tenant', () => {
    expect(loadCompanyConfiguration({ env: { ANAI_MAIL_CLIENT_ID: ' ' + clientId }, required: true })).toEqual({ clientId });
});

it('allows review-only development but requires a real client ID for the distributed build', () => {
    expect(loadCompanyConfiguration({ env: {}, required: false })).toBeNull();
    expect(() => loadCompanyConfiguration({ env: {}, required: true })).toThrow('ANAI_MAIL_CLIENT_ID');
    expect(() => loadCompanyConfiguration({
        env: { ANAI_MAIL_CLIENT_ID: '00000000-0000-0000-0000-000000000000' }, required: true,
    })).toThrow('ANAI_MAIL_CLIENT_ID');
});
