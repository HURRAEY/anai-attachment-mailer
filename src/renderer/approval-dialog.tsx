import * as Dialog from '@radix-ui/react-dialog';
import { Check, Copy } from 'lucide-react';
import { useState } from 'react';
import type { ApprovalGuide } from '../shared/contracts';

const appName = '첨부 메일 발송기';

function requestText({ provider, clientId, adminLink }: ApprovalGuide): string {
    if (provider === 'microsoft') {
        return [
            '안녕하세요. 업무에서 "' + appName + '" 프로그램을 쓰려고 합니다.',
            '수신자별로 첨부파일을 따로 붙여 개별 발송하는 프로그램이고, 로그인한 직원의 메일 주소로 발송됩니다.',
            '',
            '아래 주소에 관리자 계정으로 접속해 "수락"을 한 번만 눌러 주세요.',
            adminLink ?? '',
            '',
            '요청 권한',
            '- 로그인 정보 읽기(User.Read)',
            '- 메일 보내기(Mail.Send)',
            '- 큰 첨부파일 임시 저장과 반송 알림 확인(Mail.ReadWrite): 기존 메일을 수정하거나 삭제하지 않습니다.',
        ].join('\n');
    }

    return [
        '안녕하세요. 업무에서 "' + appName + '" 프로그램을 쓰려고 합니다.',
        '수신자별로 첨부파일을 따로 붙여 개별 발송하는 프로그램이고, 로그인한 직원의 Gmail 주소로 발송됩니다.',
        '',
        'Google Workspace 관리 콘솔에서 아래 순서로 허용해 주세요.',
        '1. 보안 > 액세스 및 데이터 관리 > API 제어 > 앱 액세스 제어',
        '2. 서드 파티 앱 관리 > 앱 추가 > OAuth 앱 이름 또는 클라이언트 ID로 검색',
        '3. 클라이언트 ID ' + clientId + ' 를 "신뢰함"으로 설정',
        '',
        '요청 권한: Gmail 메일 보내기(gmail.send) 하나뿐이며, 메일을 읽거나 삭제하지 않습니다.',
    ].join('\n');
}

export function ApprovalDialog({ guide, onClose }: { guide: ApprovalGuide | null; onClose: () => void }) {
    const [copied, setCopied] = useState(false);
    const text = guide ? requestText(guide) : '';

    async function copy(): Promise<void> {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
    }

    return (
        <Dialog.Root open={guide !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
            <Dialog.Portal>
                <Dialog.Overlay className="dialog-overlay" />
                <Dialog.Content className="dialog-content" aria-describedby={undefined}>
                    <Dialog.Title>조직 관리자의 승인이 필요해요</Dialog.Title>
                    <p>
                        회사나 학교 계정은 관리자가 이 프로그램을 먼저 허용해야 로그인할 수 있습니다. 아래 내용을 관리자에게 그대로 전달해 주세요.
                        승인은 조직마다 한 번만 받으면 되고, 허용된 뒤에는 다시 로그인하면 됩니다.
                    </p>
                    <pre className="body-preview approval-text">{text}</pre>
                    <footer className="dialog-actions">
                        <Dialog.Close asChild><button type="button" className="button secondary">닫기</button></Dialog.Close>
                        <button type="button" className="button primary" onClick={() => void copy()}>
                            {copied ? <><Check size={16} /> 복사했어요</> : <><Copy size={16} /> 요청 내용 복사</>}
                        </button>
                    </footer>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    );
}
