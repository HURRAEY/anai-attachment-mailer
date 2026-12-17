import * as Checkbox from '@radix-ui/react-checkbox';
import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useRef, useState } from 'react';
import {
    ArrowDownToLine, ArrowDownRight, ArrowLeft, ArrowRight, Check, CheckCircle2, ClipboardCheck, FileSpreadsheet,
    FolderOpen, History, LoaderCircle, LogIn, LogOut, Mail, Send, ShieldCheck, X,
} from 'lucide-react';
import type { Account, ApprovalGuide, Batch, BatchSummary, CompanyAccess, Draft, Folder, MailerApi, Provider, Recipient, Review } from '../shared/contracts';
import { ApprovalDialog } from './approval-dialog';
import { DeliveryView } from './delivery-view';
import { RecipientGrid } from './recipient-grid';
import { IconButton } from './ui/icon-button';

const emptyDraft = (): Draft => ({ subject: '', body: '', commonAttachments: [], recipients: [] });
const pages = [
    { id: 'write', label: '메일 작성', icon: Mail },
    { id: 'review', label: '첨부 검수', icon: ClipboardCheck },
    { id: 'history', label: '발송 결과', icon: History },
] as const;
type Page = typeof pages[number]['id'];

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : '작업을 처리하지 못했습니다.';
}

export function App({ api }: { api: MailerApi }) {
    const [companyAccess, setCompanyAccess] = useState<CompanyAccess | null>(null);
    const [account, setAccount] = useState<Account | null>(null);
    const [draft, setDraft] = useState<Draft>(emptyDraft);
    const [folder, setFolder] = useState<Folder | null>(null);
    const [workbook, setWorkbook] = useState('');
    const [review, setReview] = useState<Review | null>(null);
    const [page, setPage] = useState<Page>('write');
    const [history, setHistory] = useState<BatchSummary[]>([]);
    const [batches, setBatches] = useState<Record<string, Batch>>({});
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [approval, setApproval] = useState<ApprovalGuide | null>(null);
    const [notice, setNotice] = useState<{ type: 'error' | 'success'; text: string } | null>(null);
    const [pending, setPending] = useState('');
    const [sharedConfirmed, setSharedConfirmed] = useState(false);
    const actionLock = useRef(false);
    const [confirmOpen, setConfirmOpen] = useState(false);
    const cancelButton = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        let mounted = true;
        const dispose = api.onBatchChanged((batch) => {
            setBatches((current) => ({ ...current, [batch.id]: batch }));
            setHistory((current) => [batch, ...current.filter(({ id }) => id !== batch.id)].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
        });

        void Promise.all([api.getCompanyAccess(), api.getAccount()]).then(async ([initialAccess, initialAccount]) => {
            if (!mounted) return;
            setCompanyAccess(initialAccess);
            setAccount(initialAccount);
            if (initialAccount) {
                const list = await api.listBatches();
                if (mounted) setHistory(list);
            }
        }).catch((error: unknown) => {
            if (mounted) setNotice({ type: 'error', text: messageOf(error) });
        });

        return () => {
            mounted = false;
            dispose();
        };
    }, [api]);

    const busy = Boolean(pending);
    const running = Object.values(batches).some((batch) => batch.running);
    const signingIn = pending === '브라우저에서 로그인 대기 중';
    const activeBatch = selectedId ? batches[selectedId] ?? null : null;
    const checkCount = review?.rows.filter(({ issues }) => issues.length === 0).length ?? 0;

    async function perform(label: string, action: () => Promise<void>): Promise<void> {
        if (actionLock.current) return;
        actionLock.current = true;
        setNotice(null);
        setPending(label);

        try {
            await action();
        } catch (error) {
            setNotice({ type: 'error', text: messageOf(error) });
        } finally {
            actionLock.current = false;
            setPending('');
        }
    }

    function changeDraft(update: (current: Draft) => Draft): void {
        setDraft(update);
        setReview(null);
    }

    function updateRow(row: Recipient): void {
        changeDraft((current) => ({ ...current, recipients: current.recipients.map((recipient) => recipient.id === row.id ? row : recipient) }));
    }

    function addRow(): void {
        const row: Recipient = { id: crypto.randomUUID(), name: '', email: '', attachments: [] };
        changeDraft((current) => ({ ...current, recipients: [...current.recipients, row] }));
    }

    function removeRow(id: string): void {
        changeDraft((current) => ({ ...current, recipients: current.recipients.filter((row) => row.id !== id) }));
    }

    async function selectFile(row: Recipient, index: number): Promise<void> {
        await perform('파일 선택 중', async () => {
            const file = await api.selectAttachment();
            if (!file) return;

            const attachments = [...row.attachments];
            attachments[index] = file;
            updateRow({ ...row, attachments });
        });
    }

    async function addCommonFile(): Promise<void> {
        await perform('파일 선택 중', async () => {
            const file = await api.selectAttachment();
            if (!file) return;

            changeDraft((current) => ({ ...current, commonAttachments: [...(current.commonAttachments ?? []), file] }));
        });
    }

    function removeCommonFile(index: number): void {
        changeDraft((current) => ({ ...current, commonAttachments: (current.commonAttachments ?? []).filter((_, position) => position !== index) }));
    }

    async function openFile(token: string): Promise<void> {
        await perform('파일 여는 중', async () => { await api.openAttachment(token); });
    }

    async function importWorkbook(): Promise<void> {
        await perform('엑셀 읽는 중', async () => {
            const imported = await api.importExcel();
            if (!imported) return;
            setWorkbook(imported.name);
            changeDraft((current) => ({ ...current, recipients: imported.recipients }));
        });
    }

    async function chooseFolder(): Promise<void> {
        await perform('폴더 선택 중', async () => {
            const selected = await api.selectFolder();
            if (!selected) return;
            setFolder(selected);
            changeDraft((current) => ({ ...current, folderId: selected.id }));
        });
    }

    function clearWorkbook(): void {
        setWorkbook('');
        changeDraft((current) => ({ ...current, recipients: [] }));
    }

    function clearFolder(): void {
        setFolder(null);
        changeDraft((current) => ({ ...current, folderId: undefined }));
    }

    async function chooseAccount(provider: Provider): Promise<void> {
        await perform('브라우저에서 로그인 대기 중', async () => {
            const result = await api.signIn(provider);
            if (result.status === 'approval-required') {
                setApproval(result.guide);
                return;
            }

            setAccount(result.account);
            setReview(null);
            setHistory(await api.listBatches());
            setBatches({});
            setSelectedId(null);
        });
    }

    async function showApprovalGuide(): Promise<void> {
        const provider: Provider = companyAccess?.providers.microsoft === false ? 'google' : 'microsoft';
        const guide = await api.getApprovalGuide(provider);
        if (guide) setApproval(guide);
    }

    async function signOut(): Promise<void> {
        await perform('로그아웃 중', async () => {
            await api.signOut();
            setAccount(null);
            setBatches({});
            setHistory([]);
            setSelectedId(null);
        });
    }

    async function validateDraft(): Promise<void> {
        await perform('수신자와 파일 확인 중', async () => {
            setReview(await api.reviewDraft(draft));
            setPage('review');
        });
    }

    function openConfirmation(): void {
        setSharedConfirmed(false);
        setConfirmOpen(true);
    }

    async function start(): Promise<void> {
        if (!review?.id) return;
        const reviewId = review.id;

        await perform('발송 작업 시작 중', async () => {
            const batch = await api.startBatch({ reviewId, confirmSharedFiles: sharedConfirmed });
            setBatches((current) => current[batch.id] ? current : { ...current, [batch.id]: batch });
            setHistory((current) => current.some(({ id }) => id === batch.id) ? current : [batch, ...current]);
            setSelectedId(batch.id);
            setReview(null);
            setDraft(emptyDraft());
            setFolder(null);
            setWorkbook('');
            setConfirmOpen(false);
            setPage('history');
        });
    }

    async function openBatch(id: string): Promise<void> {
        await perform('작업 기록 읽는 중', async () => {
            const batch = await api.getBatch(id);
            setBatches((current) => ({ ...current, [id]: batch }));
            setSelectedId(id);
        });
    }

    async function runBatchAction(id: string, action: 'resume' | 'stop'): Promise<void> {
        await perform(action === 'resume' ? '발송 재개 중' : '발송 중지 중', async () => {
            const batch = await (action === 'resume' ? api.resumeBatch(id) : api.stopBatch(id));
            setBatches((current) => ({ ...current, [id]: batch }));
        });
    }

    const noLogin = companyAccess !== null && !companyAccess.providers.microsoft && !companyAccess.providers.google;

    return (
        <div className="workspace">
            <aside className="sidebar">
                <div className="brand"><span className="brand-mark"><Send size={21} strokeWidth={2.2} /></span><div><strong>첨부 메일 발송기</strong><span>개별 첨부 발송</span></div></div>
                <nav aria-label="작업 단계">
                    {pages.map(({ id, label, icon: Icon }) => (
                        <button key={id} className={page === id ? 'nav-item selected' : 'nav-item'} aria-current={page === id ? 'page' : undefined}
                            onClick={() => { setPage(id); setNotice(null); }} disabled={busy}>
                            <Icon size={18} />{label}{page === id && <span className="nav-indicator" />}
                        </button>
                    ))}
                </nav>
                <div className="sidebar-bottom"><ShieldCheck size={17} /><span>엑셀과 파일 검수는<br />이 PC에서 진행됩니다.</span></div>
            </aside>

            <div className="main-area">
                <header className="topbar">
                    <span className="breadcrumb">메일 발송 <span>/</span> {pages.find(({ id }) => id === page)?.label}</span>
                    <div className="session-tools">
                        {pending && <span className="pending" role="status"><LoaderCircle size={15} className="spinner" />{pending}</span>}
                        {signingIn && <button className="text-button" onClick={() => {
                            void api.cancelSignIn().catch((error: unknown) => setNotice({ type: 'error', text: messageOf(error) }));
                        }}>로그인 취소</button>}
                        {account ? (
                            <div className="account"><span className="account-dot" /> <span className="account-label" title={account.email}>{account.email}</span>
                                <button className="icon-button" title="로그아웃" aria-label="로그아웃" disabled={busy || running} onClick={() => void signOut()}><LogOut size={15} /></button>
                            </div>
                        ) : (
                            <div className="login-options">
                                <button className="button secondary" onClick={() => void chooseAccount('microsoft')} disabled={busy || companyAccess?.providers.microsoft === false}
                                    title={companyAccess?.providers.microsoft === false ? '이 설치본에는 Microsoft 로그인 정보가 없습니다.' : undefined}>
                                    <LogIn size={16} /> Microsoft로 로그인
                                </button>
                                <button className="button secondary" onClick={() => void chooseAccount('google')} disabled={busy || companyAccess?.providers.google !== true}
                                    title={companyAccess?.providers.google !== true ? '이 설치본에는 Google 로그인 정보가 없습니다.' : undefined}>
                                    <LogIn size={16} /> Google로 로그인
                                </button>
                                <button className="text-button" disabled={busy} onClick={() => void showApprovalGuide().catch((error: unknown) => setNotice({ type: 'error', text: messageOf(error) }))}>
                                    로그인이 안 되나요?
                                </button>
                            </div>
                        )}
                    </div>
                </header>

                <main className="content">
                    {notice && <div className={'notice ' + notice.type} role={notice.type === 'error' ? 'alert' : 'status'}>{notice.text}</div>}

                    {page === 'write' && <>
                        <div className="page-heading">
                            <div><h1>메일 작성</h1><p>공통 내용을 작성하고 수신자 목록과 첨부파일을 준비하세요.</p></div>
                            <button className="button primary" disabled={busy || running || draft.recipients.length === 0} onClick={() => void validateDraft()}>첨부 검수 <ArrowRight size={17} /></button>
                        </div>
                        {noLogin &&
                            <p className="notice">이 설치본에는 로그인 정보가 없습니다. 엑셀과 첨부파일 검수는 먼저 해볼 수 있어요.</p>}
                        <div className="compose-grid">
                            <section className="surface compose" aria-labelledby="compose-heading">
                                <h2 id="compose-heading">공통 메일</h2>
                                <p className="sender-line">보내는 사람: <strong>{account?.email ?? '로그인하면 내 주소로 발송됩니다'}</strong></p>
                                <label>제목<input value={draft.subject} disabled={busy} placeholder="예. 문서 전달드립니다" onChange={(event) => changeDraft((current) => ({ ...current, subject: event.target.value }))} /></label>
                                <label>본문<textarea value={draft.body} disabled={busy} rows={8} placeholder="모든 수신자에게 전달할 내용을 작성하세요. {이름}을 쓰면 수신자 이름으로 바뀝니다." onChange={(event) => changeDraft((current) => ({ ...current, body: event.target.value }))} /></label>
                            </section>
                            <section className="surface sources" aria-labelledby="sources-heading">
                                <div className="surface-heading">
                                    <div><h2 id="sources-heading">발송 자료</h2></div>
                                    <button className="text-button" disabled={busy} onClick={() => void perform('양식 저장 중', async () => {
                                        if (await api.saveTemplate()) setNotice({ type: 'success', text: '수신자 엑셀 양식을 저장했습니다.' });
                                    })}><ArrowDownToLine size={16} /> 엑셀 양식</button>
                                </div>
                                <div className={workbook ? 'source-item filled' : 'source-item'}>
                                    <button className="source-card" onClick={() => void importWorkbook()} disabled={busy}>
                                        <span className="source-icon"><FileSpreadsheet size={23} /></span>
                                        <span><strong>{workbook || '수신자 엑셀'}</strong><small>{workbook ? draft.recipients.length + '명 · 다른 엑셀 선택' : '.xlsx 파일 선택'}</small></span>
                                        <ArrowDownRight className="source-arrow" size={18} />
                                    </button>
                                    {workbook && <IconButton className="icon-button source-clear" label="엑셀 선택 취소" disabled={busy} onClick={clearWorkbook}><X size={16} /></IconButton>}
                                </div>
                                <div className={folder ? 'source-item filled' : 'source-item'}>
                                    <button className="source-card" onClick={() => void chooseFolder()} disabled={busy}>
                                        <span className="source-icon amber"><FolderOpen size={23} /></span>
                                        <span><strong>{folder?.name ?? '첨부파일 폴더'}</strong><small>{folder ? folder.count + '개 파일 · 다른 폴더 선택' : '모든 첨부파일이 담긴 폴더 선택'}</small></span>
                                        <ArrowDownRight className="source-arrow" size={18} />
                                    </button>
                                    {folder && <IconButton className="icon-button source-clear" label="폴더 선택 취소" disabled={busy} onClick={clearFolder}><X size={16} /></IconButton>}
                                </div>
                                <div className="common-files">
                                    <div className="common-files-head">
                                        <strong>공통 첨부파일</strong>
                                        <button className="text-button" disabled={busy} onClick={() => void addCommonFile()}>파일 추가</button>
                                    </div>
                                    {(draft.commonAttachments ?? []).length === 0
                                        ? <small>모든 수신자에게 똑같이 붙일 파일이 있으면 추가하세요. 없어도 됩니다.</small>
                                        : <ul>{(draft.commonAttachments ?? []).map((file, index) => (
                                            <li key={file.token ?? index}><span title={file.name}>{file.name}</span>
                                                <IconButton label={file.name + ' 제거'} disabled={busy} onClick={() => removeCommonFile(index)}><X size={15} /></IconButton></li>
                                        ))}</ul>}
                                </div>
                                <p className="source-note">엑셀에는 직원 한 명을 한 행에 입력하고, 첨부파일명에는 확장자까지 적어 주세요. 첨부가 없는 수신자는 파일 칸을 비워 두면 됩니다.</p>
                            </section>
                        </div>
                    </>}

                    {page === 'review' && <>
                        <div className="page-heading">
                            <div><h1>첨부 검수</h1><p>이메일과 첨부파일을 확인하세요. 매칭된 이름을 누르면 파일을 열 수 있어요.</p></div>
                            <div className="actions">
                                <button className="button secondary" disabled={busy || running || draft.recipients.length === 0} onClick={() => void validateDraft()}>매칭 다시 확인</button>
                                <button className="button primary" disabled={busy || running || !review?.id} onClick={openConfirmation}>최종 확인 <ArrowRight size={17} /></button>
                            </div>
                        </div>
                        {review && <div className="review-summary">
                            <span><CheckCircle2 size={18} /> {checkCount} / {draft.recipients.length}명 매칭 완료</span>
                            <span>{review.sender || 'Microsoft 계정으로 로그인해 주세요.'}</span>
                        </div>}
                        {review?.issues.length ? <ul className="notice error" role="alert">{review.issues.map((issue) => <li key={issue}>{issue}</li>)}</ul> : null}
                        {review?.sharedFiles.length ? <p className="notice">여러 명에게 연결한 파일이 있습니다. {review.sharedFiles.join(', ')}</p> : null}
                    </>}

                    {page !== 'history' && <RecipientGrid recipients={draft.recipients} review={page === 'review' ? review : null} disabled={busy}
                        onUpdate={updateRow} onAdd={addRow} onRemove={removeRow}
                        onPick={(row, index) => void selectFile(row, index)} onOpen={(token) => void openFile(token)} />}

                    {page === 'history' && <>
                        <div className="page-heading">
                            <div><h1>발송 결과</h1><p>{account?.provider === 'google'
                            ? '접수는 Gmail이 발송 요청을 받았다는 뜻입니다. Google 로그인은 메일을 읽지 않아 반송 확인을 지원하지 않으니, 도착 여부는 Gmail에서 확인해 주세요.'
                            : '접수는 Microsoft가 발송 요청을 받았다는 뜻입니다. 앱이 반송 알림을 자동으로 확인해 반송이 없으면 Sent, 반송이 오면 Failed로 표시합니다.'}</p></div>
                            <button className="button secondary" disabled={busy} onClick={() => setPage('write')}><ArrowLeft size={16} /> 메일 작성</button>
                        </div>
                        <DeliveryView history={history} batch={activeBatch} busy={busy}
                            onSelect={(id) => void openBatch(id)} onResume={(id) => void runBatchAction(id, 'resume')}
                            onStop={(id) => void runBatchAction(id, 'stop')} />
                    </>}
                </main>
            </div>

            <ApprovalDialog guide={approval} onClose={() => setApproval(null)} />
            <Dialog.Root open={confirmOpen} onOpenChange={(open) => { if (!busy) setConfirmOpen(open); }}>
                <Dialog.Portal>
                    <Dialog.Overlay className="dialog-overlay" />
                    <Dialog.Content className="dialog-content" aria-describedby={undefined} onOpenAutoFocus={(event) => { event.preventDefault(); cancelButton.current?.focus(); }}>
                        <Dialog.Title>{draft.recipients.length}명에게 개별 발송할까요?</Dialog.Title>
                        <dl className="confirm-meta"><dt>보내는 사람</dt><dd>{review?.sender}</dd><dt>제목</dt><dd>{draft.subject.trim()}</dd></dl>
                        <pre className="body-preview">{draft.body}</pre>
                        <div className="confirmation-list">
                            {draft.recipients.map((row) => (
                                <div className="confirmation-row" key={row.id}>
                                    <strong>{row.name || row.email}</strong>
                                    <span>{row.email}</span>
                                    <small>{review?.rows.find(({ id }) => id === row.id)?.files.map(({ name }) => name).join(', ')}</small>
                                </div>
                            ))}
                        </div>
                        {review?.sharedFiles.length ? (
                            <label className="checkbox">
                                <Checkbox.Root className="checkbox-box" checked={sharedConfirmed} disabled={busy} onCheckedChange={(checked) => setSharedConfirmed(checked === true)}>
                                    <Checkbox.Indicator><Check size={13} strokeWidth={3} /></Checkbox.Indicator>
                                </Checkbox.Root>
                                여러 직원에게 연결된 파일도 확인했어요.
                            </label>
                        ) : null}
                        {notice?.type === 'error' && <p className="form-error" role="alert">{notice.text}</p>}
                        <footer className="dialog-actions">
                            <Dialog.Close asChild><button ref={cancelButton} type="button" className="button secondary" disabled={busy}>검수로 돌아가기</button></Dialog.Close>
                            <button className="button primary" disabled={busy || !review?.id || (review.sharedFiles.length > 0 && !sharedConfirmed)} onClick={() => void start()}><Send size={16} /> {draft.recipients.length}명에게 개별 발송</button>
                        </footer>
                    </Dialog.Content>
                </Dialog.Portal>
            </Dialog.Root>
        </div>
    );
}
