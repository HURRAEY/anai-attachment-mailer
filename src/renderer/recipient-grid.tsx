import { ArrowUpRight, FileText, Pencil, Plus, Trash2, X } from 'lucide-react';
import type { Attachment, Recipient, Review } from '../shared/contracts';

interface Props {
    recipients: Recipient[];
    review: Review | null;
    disabled: boolean;
    onUpdate: (row: Recipient) => void;
    onAdd: () => void;
    onRemove: (id: string) => void;
    onPick: (row: Recipient, index: number) => void;
    onOpen: (token: string) => void;
}

export function RecipientGrid({ recipients, review, disabled, onUpdate, onAdd, onRemove, onPick, onOpen }: Props) {
    const reviewedRows = new Map(review?.rows.map((row) => [row.id, row]));

    return (
        <section className="surface recipients" aria-labelledby="recipient-heading">
            <div className="surface-heading">
                <div>
                    <h2 id="recipient-heading">수신자와 첨부파일 <span className="count">{recipients.length}</span></h2>
                    <p>엑셀에서 가져온 항목을 수정하거나 파일을 직접 지정할 수 있어요.</p>
                </div>
                <button className="button secondary" onClick={onAdd} disabled={disabled}><Plus size={16} /> 수신자 추가</button>
            </div>
            {recipients.length === 0 ? (
                <div className="empty"><FileText size={24} /><p>엑셀을 불러오거나 첫 수신자를 추가하세요.</p></div>
            ) : (
                <div className="table-scroll">
                    <table className="recipient-table">
                        <thead><tr><th scope="col">행</th><th scope="col">수신자</th><th scope="col">첨부파일</th><th scope="col">검수 상태</th><th scope="col"><span className="sr-only">삭제</span></th></tr></thead>
                        <tbody>
                            {recipients.map((row, position) => {
                                const checked = reviewedRows.get(row.id);
                                const rowName = String(row.sourceRow ?? position + 1) + '번 행';
                                const fileTokens = new Map(checked?.files.map((file) => [file.name.normalize('NFC').toLowerCase(), file.token]));

                                function changeAttachment(index: number, attachment?: Attachment): void {
                                    const attachments = [...row.attachments];

                                    if (attachment) attachments[index] = attachment;
                                    else attachments.splice(index, 1);

                                    onUpdate({ ...row, attachments });
                                }

                                return (
                                    <tr key={row.id}>
                                        <td className="row-number">{row.sourceRow ?? position + 1}</td>
                                        <td>
                                            <div className="recipient-fields">
                                                <input aria-label={rowName + ' 이름'} placeholder="수신자명" value={row.name} disabled={disabled} onChange={(event) => onUpdate({ ...row, name: event.target.value })} />
                                                <input aria-label={rowName + ' 이메일'} placeholder="이메일" value={row.email} disabled={disabled} onChange={(event) => onUpdate({ ...row, email: event.target.value })} />
                                            </div>
                                        </td>
                                        <td>
                                            <div className="attachment-list">
                                                {row.attachments.map((attachment, index) => {
                                                    const token = attachment.token ?? fileTokens.get(attachment.name.normalize('NFC').toLowerCase());
                                                    return (
                                                        <div className="attachment" key={index}>
                                                            <FileText size={14} />
                                                            {token ? (
                                                                <button type="button" className="file-name file-link" onClick={() => onOpen(token)} title={attachment.name}>
                                                                    <span>{attachment.name}</span><ArrowUpRight size={12} />
                                                                </button>
                                                            ) : <span className="file-name" title={attachment.name}>{attachment.name}</span>}
                                                            <button className="icon-button" title="파일 바꾸기" aria-label={rowName + ' ' + attachment.name + ' 바꾸기'} disabled={disabled} onClick={() => onPick(row, index)}><Pencil size={13} /></button>
                                                            <button className="icon-button" title="첨부 제거" aria-label={rowName + ' ' + attachment.name + ' 제거'} disabled={disabled} onClick={() => changeAttachment(index)}><X size={15} /></button>
                                                        </div>
                                                    );
                                                })}
                                                <button className="text-button" onClick={() => onPick(row, row.attachments.length)} disabled={disabled}><Plus size={14} /> 파일 지정</button>
                                            </div>
                                        </td>
                                        <td>
                                            {checked ? (
                                                checked.issues.length ? <ul className="row-errors">{checked.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>
                                                    : <span className="status accepted">매칭 완료</span>
                                            ) : <span className="muted">검수 전</span>}
                                        </td>
                                        <td><button className="icon-button remove" onClick={() => onRemove(row.id)} disabled={disabled} aria-label={rowName + ' 삭제'} title="수신자 삭제"><Trash2 size={16} /></button></td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}
        </section>
    );
}
