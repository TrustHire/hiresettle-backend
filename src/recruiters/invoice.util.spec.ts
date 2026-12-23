import { formatInvoiceNumber, renderInvoicePdf } from './invoice.util';

describe('recruiter payout invoices (#611)', () => {
  it('numbers invoices sequentially per recruiter with optional prefix', () => {
    expect(formatInvoiceNumber({ prefix: 'ACME', number: 1 })).toBe('ACME-000001');
    expect(formatInvoiceNumber({ prefix: 'ACME', number: 2 })).toBe('ACME-000002');
    expect(formatInvoiceNumber({ prefix: null, number: 7 })).toBe('INV-000007');
  });

  it('never produces duplicate numbers for different sequence values', () => {
    const numbers = new Set(
      [1, 2, 3, 4, 5].map((n) => formatInvoiceNumber({ prefix: 'R', number: n })),
    );
    expect(numbers.size).toBe(5);
  });

  it('generates a PDF containing invoice details', () => {
    const pdf = renderInvoicePdf({
      invoiceNumber: 'ACME-000001',
      recruiterLegalName: 'Jane Recruiter LLC',
      recruiterAddress: '1 Main St',
      recruiterTaxId: 'TAX-123',
      companyName: 'Acme Corp',
      companyAddress: '2 Corp Ave',
      amount: '1500.00',
      asset: 'USDC',
      txHash: 'tx_abc123',
      payoutId: 'payout_1',
      issuedAt: new Date('2026-01-01T00:00:00Z'),
    }).toString('utf8');

    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf).toContain('ACME-000001');
    expect(pdf).toContain('Jane Recruiter LLC');
    expect(pdf).toContain('Acme Corp');
    expect(pdf).toContain('1500.00 USDC');
    expect(pdf).toContain('tx_abc123');
    expect(pdf).toContain('TAX-123');
  });
});
