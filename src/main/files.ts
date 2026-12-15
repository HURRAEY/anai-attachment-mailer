import { createHash, randomUUID } from 'node:crypto';
import { open, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { lookup } from 'mime-types';
import type { Attachment, Folder, ReviewFile } from '../shared/contracts';
import { InputError } from './input-error';

// 메일 한 통 첨부 합계 한도. Exchange Online 기본 25MB에서 첨부 인코딩 증가분(약 33%)을 뺀 값이다.
export const maxAttachmentTotalBytes = 18_000_000;

interface FileEntry {
    token: string;
    name: string;
    path: string;
}

export interface CheckedAttachment extends ReviewFile {
    path: string;
    hash: string;
    mimeType: string;
}

export interface DeliveryAttachment {
    name: string;
    mimeType: string;
    bytes: Buffer;
}

const fileKey = (name: string): string => name.normalize('NFC').toLowerCase();

async function readAttachmentFile(entry: { name: string; path: string }): Promise<Buffer> {
    let file;
    try {
        file = await open(entry.path, 'r');
    } catch {
        throw new InputError(entry.name + ' 파일을 열 수 없습니다.');
    }

    try {
        const info = await file.stat();
        if (!info.isFile() || info.size === 0 || info.size > maxAttachmentTotalBytes) {
            throw new InputError(entry.name + ' 파일은 비어 있거나 18 MB를 넘거나 일반 파일이 아닙니다.');
        }

        // Read at most the allowed size even if another process grows the file after stat().
        const bytes = Buffer.allocUnsafe(info.size + 1);
        let offset = 0;
        while (offset < bytes.length) {
            const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
        }

        if (offset !== info.size) throw new InputError(entry.name + ' 크기가 바뀌었습니다. 파일을 다시 검수해 주세요.');
        return bytes.subarray(0, offset);
    } catch (error) {
        if (error instanceof InputError) throw error;
        throw new InputError(entry.name + ' 파일을 읽을 수 없습니다.');
    } finally {
        await file.close();
    }
}

function digest(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex');
}

export async function readApprovedAttachment(file: CheckedAttachment): Promise<DeliveryAttachment> {
    const bytes = await readAttachmentFile(file);
    if (bytes.length !== file.size || digest(bytes) !== file.hash) {
        throw new InputError(file.name + ' 내용이 바뀌었습니다. 파일을 다시 검수해 주세요.');
    }

    return { name: file.name, mimeType: file.mimeType, bytes };
}

export class FileCatalog {
    private files = new Map<string, FileEntry>();
    private folder: { id: string; byName: Map<string, FileEntry[]> } | null = null;

    async selectFolder(path: string): Promise<Folder> {
        const entries = await readdir(path, { withFileTypes: true });
        const id = randomUUID();
        const byName = new Map<string, FileEntry[]>();
        let count = 0;

        for (const entry of entries) {
            if (!entry.isFile()) continue;

            const file = this.register(join(path, entry.name));
            const key = fileKey(file.name);
            const matches = byName.get(key) ?? [];
            matches.push(file);
            byName.set(key, matches);
            count++;
        }

        this.folder = { id, byName };
        return { id, name: basename(path), count };
    }

    selectAttachment(path: string): Attachment {
        const { name, token } = this.register(path);
        return { name, token };
    }

    private register(path: string): FileEntry {
        const entry = { token: randomUUID(), name: basename(path), path };
        this.files.set(entry.token, entry);
        return entry;
    }

    getFile(token: string): FileEntry {
        const entry = this.files.get(token);
        if (!entry) throw new InputError('파일을 다시 선택해 주세요.');
        return entry;
    }

    async checkAttachment({ attachment, folderId }: { attachment: Attachment; folderId?: string }): Promise<CheckedAttachment> {
        let entry: FileEntry;
        if (attachment.token) {
            entry = this.getFile(attachment.token);
        } else {
            if (this.folder?.id !== folderId || !this.folder) {
                throw new InputError(attachment.name + ' 파일이 있는 폴더를 선택해 주세요.');
            }

            const matches = this.folder.byName.get(fileKey(attachment.name)) ?? [];
            const [match] = matches;
            if (matches.length > 1) throw new InputError(attachment.name + ' 이름의 파일이 여러 개입니다. 직접 선택해 주세요.');
            if (!match) throw new InputError(attachment.name + ' 파일을 폴더에서 찾지 못했습니다.');

            entry = match;
        }

        const bytes = await readAttachmentFile(entry);
        return { ...entry, size: bytes.length, hash: digest(bytes), mimeType: lookup(entry.name) || 'application/octet-stream' };
    }
}
