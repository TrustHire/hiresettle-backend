import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CreateCostCenterDto } from './dto/create-cost-center.dto';
import { UpdateCostCenterDto } from './dto/update-cost-center.dto';

@Injectable()
export class CostCentersService {
  private readonly logger = new Logger(CostCentersService.name);

  constructor(private readonly prisma: PrismaService) {}

  async create(companyId: string, dto: CreateCostCenterDto) {
    try {
      const created = await this.prisma.costCenter.create({
        data: {
          companyId,
          name: dto.name.trim(),
          code: dto.code.trim().toUpperCase(),
          budget: BigInt(dto.budget),
        },
      });
      return this.serialize(created, 0n);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(`Cost center code "${dto.code}" already exists`);
      }
      throw error;
    }
  }

  async findAll(companyId: string) {
    const [centers, spendRows] = await Promise.all([
      this.prisma.costCenter.findMany({
        where: { companyId },
        orderBy: { code: 'asc' },
      }),
      this.prisma.engagement.groupBy({
        by: ['costCenterId'],
        where: { companyId, costCenterId: { not: null }, archivedAt: null },
        _sum: { totalAmount: true },
        _count: { id: true },
      }),
    ]);

    const spendByCenter = new Map<string, { spent: bigint; engagementCount: number }>();
    for (const row of spendRows) {
      if (row.costCenterId) {
        spendByCenter.set(row.costCenterId, {
          spent: row._sum.totalAmount ?? 0n,
          engagementCount: row._count.id,
        });
      }
    }

    return centers.map((c) => {
      const stats = spendByCenter.get(c.id);
      return this.serialize(c, stats?.spent ?? 0n, stats?.engagementCount ?? 0);
    });
  }

  async findOne(companyId: string, id: string) {
    const center = await this.prisma.costCenter.findFirst({
      where: { id, companyId },
    });
    if (!center) {
      throw new NotFoundException(`Cost center ${id} not found`);
    }
    const agg = await this.prisma.engagement.aggregate({
      where: { costCenterId: id, archivedAt: null },
      _sum: { totalAmount: true },
      _count: { id: true },
    });
    return this.serialize(center, agg._sum.totalAmount ?? 0n, agg._count.id);
  }

  async update(companyId: string, id: string, dto: UpdateCostCenterDto) {
    const existing = await this.prisma.costCenter.findFirst({ where: { id, companyId } });
    if (!existing) {
      throw new NotFoundException(`Cost center ${id} not found`);
    }

    try {
      const updated = await this.prisma.costCenter.update({
        where: { id },
        data: {
          ...(dto.name !== undefined && { name: dto.name.trim() }),
          ...(dto.code !== undefined && { code: dto.code.trim().toUpperCase() }),
          ...(dto.budget !== undefined && { budget: BigInt(dto.budget) }),
        },
      });
      const agg = await this.prisma.engagement.aggregate({
        where: { costCenterId: id, archivedAt: null },
        _sum: { totalAmount: true },
        _count: { id: true },
      });
      return this.serialize(updated, agg._sum.totalAmount ?? 0n, agg._count.id);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(`Cost center code "${dto.code}" already exists`);
      }
      throw error;
    }
  }

  async remove(companyId: string, id: string) {
    const existing = await this.prisma.costCenter.findFirst({ where: { id, companyId } });
    if (!existing) {
      throw new NotFoundException(`Cost center ${id} not found`);
    }
    await this.prisma.costCenter.delete({ where: { id } });
    return { deleted: true, id };
  }

  /**
   * Validates that `costCenterId` belongs to `companyId` and returns a non-blocking
   * warning string if adding `additionalAmount` exceeds the cost center's budget.
   */
  async checkBudgetWarning(
    companyId: string,
    costCenterId: string,
    additionalAmount: bigint,
  ): Promise<string | null> {
    const center = await this.prisma.costCenter.findFirst({
      where: { id: costCenterId, companyId },
    });
    if (!center) {
      throw new NotFoundException(`Cost center ${costCenterId} not found for this company`);
    }

    const agg = await this.prisma.engagement.aggregate({
      where: { costCenterId, archivedAt: null },
      _sum: { totalAmount: true },
    });
    const currentSpent = agg._sum.totalAmount ?? 0n;
    const projected = currentSpent + additionalAmount;

    if (projected > center.budget) {
      const warning =
        `Cost center ${center.code} (${center.name}) budget exceeded: ` +
        `projected ${projected.toString()} > budget ${center.budget.toString()}`;
      this.logger.warn(warning);
      return warning;
    }

    return null;
  }

  private serialize(
    center: {
      id: string;
      companyId: string;
      name: string;
      code: string;
      budget: bigint;
      createdAt: Date;
      updatedAt: Date;
    },
    spent: bigint,
    engagementCount = 0,
  ) {
    return {
      ...center,
      budget: center.budget.toString(),
      spent: spent.toString(),
      remaining: (center.budget - spent).toString(),
      overBudget: spent > center.budget,
      engagementCount,
    };
  }
}


  // Issue #613
  async getReport(
    requesterId: string,
    companyId: string,
    opts: { from?: string; to?: string; groupBy?: string; format?: string },
  ) {
    await this.assertCanViewReport(requesterId, companyId);

    const from = opts.from ? new Date(opts.from) : undefined;
    const to = opts.to ? new Date(opts.to) : undefined;
    if (from && isNaN(from.getTime())) throw new BadRequestException('Invalid from date');
    if (to && isNaN(to.getTime())) throw new BadRequestException('Invalid to date');

    const engagements = await this.prisma.engagement.findMany({
      where: {
        companyId,
        costCenterId: { not: null },
        ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
      },
      select: {
        id: true,
        costCenterId: true,
        tokenAddress: true,
        totalAmount: true,
        releasedAmount: true,
        fundingRateUsd: true,
        createdAt: true,
        costCenter: { select: { id: true, name: true, code: true } },
        milestones: { select: { refunds: { select: { amount: true, status: true } } } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const rows = new Map<string, any>();
    for (const e of engagements) {
      const month = e.createdAt.toISOString().slice(0, 7); // YYYY-MM
      const key = opts.groupBy === 'month'
        ? `${e.costCenterId}|${e.tokenAddress}|${month}`
        : `${e.costCenterId}|${e.tokenAddress}`;
      if (!rows.has(key)) {
        rows.set(key, {
          costCenterId: e.costCenterId,
          costCenterCode: e.costCenter?.code ?? null,
          costCenterName: e.costCenter?.name ?? null,
          asset: e.tokenAddress,
          ...(opts.groupBy === 'month' ? { month } : {}),
          committed: 0n,
          released: 0n,
          refunded: 0n,
          committedUsd: 0,
          releasedUsd: 0,
          refundedUsd: 0,
        });
      }
      const row = rows.get(key);
      const committed = BigInt(e.totalAmount ?? 0);
      const released = BigInt(e.releasedAmount ?? 0);
      let refunded = 0n;
      for (const m of e.milestones ?? []) {
        for (const r of m.refunds ?? []) {
          refunded += BigInt(r.amount ?? 0);
        }
      }
      row.committed += committed;
      row.released += released;
      row.refunded += refunded;
      const rate = e.fundingRateUsd ?? null;
      if (rate != null) {
        // amounts are in stroops (7 decimals) in this codebase
        const factor = rate / 10_000_000;
        row.committedUsd += Number(committed) * factor;
        row.releasedUsd += Number(released) * factor;
        row.refundedUsd += Number(refunded) * factor;
      }
    }

    const data = Array.from(rows.values()).map((r) => ({
      ...r,
      committed: r.committed.toString(),
      released: r.released.toString(),
      refunded: r.refunded.toString(),
      committedUsd: Number(r.committedUsd.toFixed(2)),
      releasedUsd: Number(r.releasedUsd.toFixed(2)),
      refundedUsd: Number(r.refundedUsd.toFixed(2)),
    }));

    if (opts.format === 'csv') {
      return { format: 'csv', content: this.toCsv(data, opts.groupBy === 'month') };
    }
    return { data, groupBy: opts.groupBy ?? 'total', from: opts.from ?? null, to: opts.to ?? null };
  }

  private toCsv(data: any[], monthly: boolean): string {
    const headers = [
      'costCenterId','costCenterCode','costCenterName','asset',
      ...(monthly ? ['month'] : []),
      'committed','released','refunded','committedUsd','releasedUsd','refundedUsd'
    ];
    const escape = (v: any) => {
      if (v === null || v === undefined) return '';
      const s = String(v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g,'""') + '"' : s;
    };
    const lines = [headers.join(',')];
    for (const row of data) {
      lines.push(headers.map((h) => escape(row[h])).join(','));
    }
    return lines.join('\n') + '\n';
  }

  private async assertCanViewReport(requesterId: string, companyId: string) {
    // Owner (company user themselves) or BILLING/finance member.
    const company = await this.prisma.user.findUnique({ where: { id: companyId }, select: { id: true, role: true } });
    if (!company) throw new NotFoundException('Company not found');

    if (requesterId === companyId) return; // owner
    const membership = await this.prisma.companyMember.findFirst({
      where: { companyId, memberId: requesterId },
      select: { companyRole: true },
    });
    if (!membership) throw new ForbiddenException('No access to this company');
    const role = String(membership.companyRole);
    if (role !== 'OWNER' && role !== 'BILLING') {
      throw new ForbiddenException('Only owners and finance members can view the cost center report');
    }
  }
