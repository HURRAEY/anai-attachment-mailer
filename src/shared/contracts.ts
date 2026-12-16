import { z } from 'zod';

const entraId = z.uuid().refine((value) => value !== '00000000-0000-0000-0000-000000000000');

export const configSchema = z.object({ clientId: entraId });

export const attachmentSchema = z.object({
    name: z.string().min(1),
    token: z.uuid().optional(),
});

const recipientSchema = z.object({
    id: z.uuid(),
    sourceRow: z.number().int().positive().optional(),
    name: z.string(),
    email: z.string(),
    attachments: z.array(attachmentSchema),
});

export const draftSchema = z.object({
    subject: z.string(),
    body: z.string(),
    folderId: z.uuid().optional(),
    commonAttachments: z.array(attachmentSchema).optional(),
    recipients: z.array(recipientSchema),
});

export const confirmSchema = z.object({
    reviewId: z.uuid(),
    confirmSharedFiles: z.boolean(),
});

export type Configuration = z.infer<typeof configSchema>;
export type Draft = z.infer<typeof draftSchema>;
export type Recipient = z.infer<typeof recipientSchema>;
export type Attachment = z.infer<typeof attachmentSchema>;
export type ConfirmRequest = z.infer<typeof confirmSchema>;

export interface CompanyAccess {
    loginAvailable: boolean;
}

export interface Account {
    email: string;
    name: string;
}

export interface ExcelImport {
    name: string;
    recipients: Recipient[];
}

export interface Folder {
    id: string;
    name: string;
    count: number;
}

export interface ReviewFile {
    name: string;
    token: string;
    size: number;
}

export interface ReviewRow {
    id: string;
    files: ReviewFile[];
    issues: string[];
}

export interface Review {
    id: string | null;
    sender: string;
    rows: ReviewRow[];
    issues: string[];
    sharedFiles: string[];
}

export type DeliveryStatus = 'queued' | 'sending' | 'accepted' | 'failed' | 'review' | 'unknown';

export interface DeliveryRow {
    id: string;
    name: string;
    email: string;
    files: string[];
    status: DeliveryStatus;
    note: string | null;
    // 반송 확인 결과: 'bounced'는 배달 실패 알림이 온 상태, 'clear'는 확인 시점까지 반송이 없는 상태, null은 아직 확인 전이다.
    delivery: 'bounced' | 'clear' | null;
}

export interface BatchSummary {
    id: string;
    sender: string;
    subject: string;
    createdAt: string;
    total: number;
    remaining: number;
}

export interface Batch extends BatchSummary {
    rows: DeliveryRow[];
    running: boolean;
    stopping: boolean;
    note: string | null;
    deliveryCheckedAt: string | null;
}

export interface MailerApi {
    getCompanyAccess(): Promise<CompanyAccess>;
    getAccount(): Promise<Account | null>;
    signIn(): Promise<Account>;
    cancelSignIn(): Promise<void>;
    signOut(): Promise<void>;
    importExcel(): Promise<ExcelImport | null>;
    saveTemplate(): Promise<boolean>;
    selectFolder(): Promise<Folder | null>;
    selectAttachment(): Promise<Attachment | null>;
    openAttachment(token: string): Promise<'opened' | 'located'>;
    reviewDraft(draft: Draft): Promise<Review>;
    startBatch(confirm: ConfirmRequest): Promise<Batch>;
    listBatches(): Promise<BatchSummary[]>;
    getBatch(id: string): Promise<Batch>;
    resumeBatch(id: string): Promise<Batch>;
    stopBatch(id: string): Promise<Batch>;
    onBatchChanged(listener: (batch: Batch) => void): () => void;
}
