import { ClipboardList, LoaderCircle, Pause, Play } from 'lucide-react';
import type { Batch, BatchSummary, DeliveryRow, DeliveryStatus } from '../shared/contracts';

const labels: Record<DeliveryStatus, string> = {
    queued: '미전송',
    sending: '전송 중',
    accepted: '발송 요청 접수',
    failed: '실패',
    review: '재검수 필요',
    unknown: '확인 필요',
};

function describe(row: DeliveryRow): { label: string; className: string; note: string | null } {
    if (row.status === 'accepted' && row.delivery === 'bounced') {
        return { label: 'Failed', className: 'failed', note: '받는 쪽에서 메일을 받지 못했다는 반송 알림이 도착했습니다. 주소를 확인해 주세요.' };
    }

    if (row.status === 'accepted' && row.delivery === 'clear') {
        return { label: 'Sent', className: 'accepted', note: row.note };
    }

    return { label: labels[row.status], className: row.status, note: row.note };
}

export function DeliveryView({ history, batch, busy, onSelect, onResume, onStop }: {
    history: BatchSummary[];
    batch: Batch | null;
    busy: boolean;
    onSelect: (id: string) => void;
    onResume: (id: string) => void;
    onStop: (id: string) => void;
}) {
    if (history.length === 0 && !batch) {
        return <section className="surface empty"><ClipboardList size={25} /><p>이 계정의 발송 기록이 여기에 표시됩니다.</p></section>;
    }

    return (
        <div className="result-layout">
            <section className="surface history-list" aria-label="발송 작업">
                <h2>발송 작업</h2>
                {history.map((item) => (
                    <button key={item.id} className={batch?.id === item.id ? 'history-item selected' : 'history-item'} onClick={() => onSelect(item.id)} disabled={busy}>
                        <strong>{item.subject}</strong>
                        <span>{new Date(item.createdAt).toLocaleString('ko-KR')} · {item.total}명</span>
                    </button>
                ))}
            </section>
            {batch && <section className="surface result" aria-label="선택한 발송 작업">
                <div className="surface-heading">
                    <div><h2>{batch.subject}</h2><p>{batch.sender} · {batch.total}명</p></div>
                    {batch.running ? (
                        <button className="button secondary" disabled={busy || batch.stopping} onClick={() => onStop(batch.id)}>
                            {batch.stopping ? <LoaderCircle className="spinner" size={16} /> : <Pause size={16} />}
                            {batch.stopping ? '중지 대기' : '발송 중지'}
                        </button>
                    ) : batch.remaining > 0 && (
                        <button className="button primary" disabled={busy} onClick={() => onResume(batch.id)}><Play size={16} /> 발송 재개</button>
                    )}
                </div>
                <div className="stats" aria-live="polite">
                    <span><b>{batch.rows.filter(({ status, delivery }) => status === 'accepted' && delivery !== 'bounced').length}</b> {batch.deliveryCheckedAt ? 'Sent' : '접수'}</span>
                    <span><b>{batch.remaining}</b> 미전송</span>
                    <span><b>{batch.rows.filter(({ status }) => status === 'failed' || status === 'review' || status === 'unknown').length + batch.rows.filter(({ status, delivery }) => status === 'accepted' && delivery === 'bounced').length}</b> 조치 필요</span>
                </div>
                {batch.deliveryCheckedAt && <p className="notice compact" role="status">
                    {new Date(batch.deliveryCheckedAt).toLocaleTimeString('ko-KR')}에 반송 알림을 확인했습니다. 반송이 없으면 Sent, 반송이 오면 Failed로 표시하며, 늦게 오는 반송은 발송 후 약 10분까지 자동으로 다시 확인합니다.
                </p>}
                {batch.note && <p className="notice compact" role="status">{batch.note}</p>}
                {batch.rows.some(({ status }) => status === 'review') && <p className="notice compact">재검수가 필요한 행은 해당 수신자만 새 작업에 넣어 다시 검수해 주세요.</p>}
                <div className="table-scroll">
                    <table className="results-table">
                        <thead><tr><th scope="col">수신자</th><th scope="col">첨부파일</th><th scope="col">처리 결과</th></tr></thead>
                        <tbody>
                            {batch.rows.map((row) => {
                                const { label, className, note } = describe(row);

                                return (
                                <tr key={row.id}>
                                    <td><strong>{row.name || row.email}</strong>{row.name && <small>{row.email}</small>}</td>
                                    <td><ul className="plain-list">{row.files.map((name, index) => <li key={index}>{name}</li>)}</ul></td>
                                    <td><span className={'status ' + className}>{label}</span>{note && <small>{note}</small>}</td>
                                </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            </section>}
        </div>
    );
}
