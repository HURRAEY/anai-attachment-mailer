import { configSchema, googleConfigSchema } from '../shared/contracts';
import type { Configuration, GoogleConfiguration } from '../shared/contracts';

type Environment = Record<string, string | undefined>;

export function loadCompanyConfiguration({ env, required }: {
    env: Environment;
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

// Google 로그인은 선택 기능이다. 값을 하나도 넣지 않으면 꺼지고, 하나만 넣거나 형식이 틀리면 빌드를 막는다.
export function loadGoogleConfiguration(env: Environment): GoogleConfiguration | null {
    const clientId = env.MAIL_GOOGLE_CLIENT_ID?.trim() ?? '';
    const clientSecret = env.MAIL_GOOGLE_CLIENT_SECRET?.trim() ?? '';
    if (!clientId && !clientSecret) return null;

    const config = googleConfigSchema.safeParse({ clientId, clientSecret });
    if (!config.success) {
        throw new Error('Google 로그인에는 MAIL_GOOGLE_CLIENT_ID와 MAIL_GOOGLE_CLIENT_SECRET이 모두 필요합니다.');
    }

    return config.data;
}
