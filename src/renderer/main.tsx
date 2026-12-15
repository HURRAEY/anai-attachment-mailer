import { createRoot } from 'react-dom/client';
import type { MailerApi } from '../shared/contracts';
import { App } from './app';
import './styles.css';

declare global {
    interface Window {
        mailer: MailerApi;
    }
}

const target = document.getElementById('root');
if (!target) throw new Error('화면을 시작할 수 없습니다.');

createRoot(target).render(<App api={window.mailer} />);
