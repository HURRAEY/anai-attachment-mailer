import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import type { Cell, Row } from 'exceljs';
import type { Recipient } from '../shared/contracts';
import { InputError } from './input-error';

const attachmentHeader = /^첨부파일([1-9]\d*)$/u;
const columns = ['수신자명', '이메일', '첨부파일1', '첨부파일2'];

function readText(cell: Cell): string {
    const value = cell.value;
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'object' && 'hyperlink' in value && typeof value.text === 'string') {
        return value.text.trim();
    }

    throw new InputError(cell.address + ' 셀은 텍스트로 입력해 주세요. 수식이나 숫자는 텍스트 값으로 바꿔 주세요.');
}

function readHeaders(row: Row): { name?: number; email: number; attachments: number[] } {
    const headerIndexes = new Map<string, number>();

    row.eachCell((cell, column) => {
        const key = readText(cell);
        if (!key) return;
        if (headerIndexes.has(key)) throw new InputError('엑셀에 같은 열 이름이 있습니다. ' + key);
        headerIndexes.set(key, column);
    });

    const email = headerIndexes.get('이메일');
    const firstAttachment = headerIndexes.get('첨부파일1');
    if (!email || !firstAttachment) {
        throw new InputError('첫 시트의 첫 줄에 이메일과 첨부파일1 열을 넣어 주세요. 앱에서 엑셀 양식을 저장할 수 있습니다.');
    }

    const attachments = [...headerIndexes]
        .flatMap(([name, column]) => {
            const match = attachmentHeader.exec(name);
            return match ? [{ order: Number(match[1]), column }] : [];
        })
        .sort((left, right) => left.order - right.order)
        .map(({ column }) => column);

    return { name: headerIndexes.get('수신자명'), email, attachments };
}

export async function importRecipients(filePath: string): Promise<Recipient[]> {
    const workbook = new ExcelJS.Workbook();
    try {
        await workbook.xlsx.readFile(filePath);
    } catch {
        throw new InputError('엑셀을 읽지 못했습니다. 암호가 걸리지 않은 .xlsx 파일을 선택해 주세요.');
    }

    const sheet = workbook.worksheets[0];
    if (!sheet) throw new InputError('엑셀에서 수신자 시트를 찾지 못했습니다.');

    const header = readHeaders(sheet.getRow(1));
    const recipients: Recipient[] = [];

    sheet.eachRow((row, index) => {
        if (index === 1) return;

        const name = header.name ? readText(row.getCell(header.name)) : '';
        const email = readText(row.getCell(header.email));
        const attachments = header.attachments.map((column) => readText(row.getCell(column))).filter(Boolean);
        if (!name && !email && attachments.length === 0) return;

        recipients.push({
            id: randomUUID(),
            sourceRow: index,
            name,
            email,
            attachments: attachments.map((name) => ({ name })),
        });
    });

    if (recipients.length === 0) throw new InputError('첫 시트에 수신자를 한 명 이상 입력해 주세요.');
    return recipients;
}

export async function saveWorkbookTemplate(filePath: string): Promise<void> {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('수신자', { views: [{ state: 'frozen', ySplit: 1 }] });

    sheet.columns = columns.map((header, index) => ({ header, width: index === 0 ? 18 : 34, style: { numFmt: '@' } }));
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF184F4E' } };
    sheet.getRow(1).height = 23;

    await workbook.xlsx.writeFile(filePath);
}
