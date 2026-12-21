export interface InvoiceNumberInput {
  prefix?: string | null;
  number: number;
}

export function formatInvoiceNumber(input: InvoiceNumberInput): string {
  const n = Math.max(1, Math.floor(input.number));
  const prefix = (input.prefix ?? '').trim();
  const padded = String(n).padStart(6, '0');
  return prefix ? `${prefix}-${padded}` : `INV-${padded}`;
}

export interface InvoicePdfInput {
  invoiceNumber: string;
  recruiterName?: string | null;
  recruiterLegalName?: string | null;
  recruiterAddress?: string | null;
  recruiterTaxId?: string | null;
  companyName?: string | null;
  companyAddress?: string | null;
  amount: string;
  asset: string;
  txHash?: string | null;
  payoutId: string;
  issuedAt: Date;
}

function escapePdfText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[\r\n]+/g, ' ');
}

export function renderInvoicePdf(input: InvoicePdfInput): Buffer {
  const lines = [
    `Invoice: ${input.invoiceNumber}`,
    `Payout ID: ${input.payoutId}`,
    `Issued: ${input.issuedAt.toISOString()}`,
    `Recruiter: ${input.recruiterLegalName || input.recruiterName || 'N/A'}`,
    `Recruiter Address: ${input.recruiterAddress || 'N/A'}`,
    `Recruiter Tax ID: ${input.recruiterTaxId || 'N/A'}`,
    `Company: ${input.companyName || 'N/A'}`,
    `Company Address: ${input.companyAddress || 'N/A'}`,
    `Amount: ${input.amount} ${input.asset}`,
    `Transaction Hash: ${input.txHash || 'N/A'}`,
  ];

  // Minimal single-page PDF with text content.
  const textOps = lines
    .map((line, i) => {
      const y = 750 - i * 24;
      return `BT /F1 12 Tf 50 ${y} Td (${escapePdfText(line)}) Tj ET`;
    })
    .join('\n');

  const objects: string[] = [];
  objects.push('1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj');
  objects.push('2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj');
  objects.push(
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
  );
  objects.push('4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj');
  const stream = textOps;
  objects.push(`5 0 obj << /Length ${Buffer.byteLength(stream, 'utf8')} >> stream\n${stream}\nendstream endobj`);

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj + '\n';
  }
  const xrefStart = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}
