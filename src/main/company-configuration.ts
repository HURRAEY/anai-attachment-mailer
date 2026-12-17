import { configSchema } from '../shared/contracts';
import type { Configuration } from '../shared/contracts';

export function loadCompanyConfiguration({ env, required }: {
    env: Record<string, string | undefined>;
    required: boolean;
}): Configuration | null {
    const clientId = env.MAIL_CLIENT_ID?.trim() ?? '';
    if (!clientId && !required) return null;

    const config = configSchema.safeParse({ clientId });
    if (!config.success) {
        throw new Error('배포용 빌드에는 MAIL_CLIENT_ID가 필요합니다.');
    }

    return config.data;
}
