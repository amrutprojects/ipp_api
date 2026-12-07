import { Readable } from 'node:stream';
import { ZipFile } from 'yazl';

/*
 * A workbook (.xlsx, Office Open XML) of one sheet or more, every filled cell text: an ID keeps its leading zeros, 0 and No
 * stay as they are, and nothing is ever read as a formula (a value starting with =, +, - or @ stays the text it is). Made with
 * the ZIP writer the panel already uses, no library of its own. A sheet's XML is written row by row into the ZIP, so a large
 * sheet is never held in memory as one text.
 */
export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export interface SheetRow {
  cells: (string | null)[];
  bold?: boolean;
}

export interface Sheet {
  name: string;
  rows: SheetRow[];
  /* The columns' widths, in characters. */
  widths?: number[];
  /* The first row is the heading: it stays in view while scrolling, and Excel's filter buttons are on it. */
  header?: boolean;
}

/* The longest text a cell can hold, and the most rows a sheet can have. */
const CELL_MAX = 32_767;
export const SHEET_MAX_ROWS = 1_048_576;

/* Whether XML 1.0 can hold a character (not most control characters, nor an unpaired surrogate). */
const xmlChar = (ch: string) => {
  const c = ch.codePointAt(0) ?? 0;
  return c === 0x09 || c === 0x0a || c === 0x0d || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || c >= 0x10000;
};

const escape = (v: string) =>
  [...v]
    .filter(xmlChar)
    .join('')
    .slice(0, CELL_MAX)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/* A, B, …, Z, AA, AB, … */
export function columnName(index: number): string {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';

const contentTypes = (sheets: number) => `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
${Array.from({ length: sheets }, (_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>\n`).join('')}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;
const ROOT_RELS = `${XML}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
/* rId1 … rIdN: the sheets; rIdN+1: the styles. */
const workbookRels = (sheets: number) => `${XML}<Relationships xmlns="${PKG_REL}">
${Array.from({ length: sheets }, (_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>\n`).join('')}<Relationship Id="rId${sheets + 1}" Type="${REL}/styles" Target="styles.xml"/>
</Relationships>`;
/* Style 0: plain text; 1: bold text. */
const STYLES = `${XML}<styleSheet xmlns="${MAIN}">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="2"><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

const rowXml = (row: SheetRow, r: number) =>
  `<row r="${r + 1}">${row.cells
    .map((v, c) =>
      v === null
        ? ''
        : `<c r="${columnName(c)}${r + 1}" t="inlineStr" s="${row.bold ? 1 : 0}"><is><t xml:space="preserve">${escape(v)}</t></is></c>`,
    )
    .join('')}</row>`;

/* A sheet's XML, in parts of up to 500 rows. */
function* sheetXml({ rows, widths = [], header = false }: Sheet): Generator<string> {
  const cols = widths.length
    ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    : '';
  const views = header
    ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    : '';
  yield `${XML}<worksheet xmlns="${MAIN}">${views}${cols}<sheetData>`;
  for (let r = 0; r < rows.length; r += 500) yield rows.slice(r, r + 500).map((row, i) => rowXml(row, r + i)).join('');
  const width = Math.max(1, ...rows.map((row) => row.cells.length));
  const filter = header && rows.length ? `<autoFilter ref="A1:${columnName(width - 1)}${rows.length}"/>` : '';
  yield `</sheetData>${filter}</worksheet>`;
}

/* A sheet's name as Excel takes it: at most 31 characters, none of [ ] : * ? / \. */
const sheetName = (name: string, i: number) => name.replace(/[[\]:*?/\\]/g, ' ').slice(0, 31).trim() || `Sheet${i + 1}`;

/* The .xlsx file of the sheets, in order (each sheet's name is to be unique). */
export function xlsxBook(sheets: Sheet[]): Promise<Buffer> {
  const big = sheets.find((s) => s.rows.length > SHEET_MAX_ROWS);
  if (big) return Promise.reject(new RangeError(`The sheet "${big.name}" has more rows than Excel can hold`));
  const names = sheets
    .map((s, i) => `<sheet name="${escape(sheetName(s.name, i))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
    .join('');
  const workbook = `${XML}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets>${names}</sheets></workbook>`;
  const zip = new ZipFile();
  const parts: [string, string][] = [
    ['[Content_Types].xml', contentTypes(sheets.length)],
    ['_rels/.rels', ROOT_RELS],
    ['xl/workbook.xml', workbook],
    ['xl/_rels/workbook.xml.rels', workbookRels(sheets.length)],
    ['xl/styles.xml', STYLES],
  ];
  for (const [path, content] of parts) zip.addBuffer(Buffer.from(content, 'utf8'), path);
  sheets.forEach((s, i) =>
    zip.addReadStream(Readable.from(sheetXml(s), { objectMode: false }), `xl/worksheets/sheet${i + 1}.xml`),
  );
  zip.end();
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (c: Buffer) => chunks.push(c));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
  });
}

/* The .xlsx file of one sheet; `widths` are the columns' widths, in characters. */
export const xlsx = (name: string, rows: SheetRow[], widths: number[] = []): Promise<Buffer> =>
  xlsxBook([{ name, rows, widths }]);
