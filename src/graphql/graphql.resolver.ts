import { Args, Context, Int, Query, Resolver } from "@nestjs/graphql";
import { EngagementStatus } from "@prisma/client";
import { PrismaService } from "../common/prisma/prisma.service";
import {
  GraphqlEngagement,
  GraphqlMilestone,
  GraphqlUser,
} from "./graphql.types";
import {
  GraphqlContext,
  serializeMilestone,
  userSelect,
} from "./loaders/graphql-loaders";

/**
 * Scalar engagement columns only — company/recruiter/arbiter/milestones are
 * resolved through request-scoped DataLoaders (#515), see
 * EngagementFieldsResolver.
 *
 * Confidential engagements (#569) mask the company identity until the viewer
 * (recruiter) has accepted the NDA.
 */
function serializeEngagement(
  engagement: any,
  revealCompany = false,
): GraphqlEngagement {
  const masked = engagement.confidential === true && !revealCompany;
  return {
    ...engagement,
    companyName: masked ? null : engagement.companyName,
    companyLogo: masked ? null : engagement.companyLogo,
    companyWebsite: masked ? null : engagement.companyWebsite,
    totalAmount: engagement.totalAmount.toString(),
    releasedAmount: engagement.releasedAmount.toString(),
  } as GraphqlEngagement;
}

/**
 * A viewer may see a confidential engagement's company identity only if they
 * are the assigned recruiter and have recorded NDA acceptance.
 */
function canRevealCompany(
  engagement: any,
  viewerAddress: string | null | undefined,
): boolean {
  if (engagement.confidential !== true) return true;
  if (!viewerAddress) return false;
  if (engagement.recruiterAddress !== viewerAddress) return false;
  return Boolean(engagement.ndaAcceptedAt);
}

@Resolver()
export class GraphqlResolver {
  constructor(private readonly prisma: PrismaService) {}

  @Query(() => [GraphqlUser])
  users(): Promise<GraphqlUser[]> {
    return this.prisma.user.findMany({
      select: userSelect,
      orderBy: { createdAt: "desc" },
    });
  }

  @Query(() => GraphqlUser, { nullable: true })
  user(
    @Args("stellarAddress") stellarAddress: string,
    @Context() ctx: GraphqlContext,
  ): Promise<GraphqlUser | null> {
    return ctx.loaders.users.load(stellarAddress);
  }

  @Query(() => [GraphqlEngagement])
  async engagements(
    @Args("status", { type: () => EngagementStatus, nullable: true })
    status?: EngagementStatus,
    @Args("skip", { type: () => Int, nullable: true, defaultValue: 0 })
    skip = 0,
    @Args("take", { type: () => Int, nullable: true, defaultValue: 20 })
    take = 20,
    @Context() ctx?: GraphqlContext,
  ): Promise<GraphqlEngagement[]> {
    const engagements = await this.prisma.engagement.findMany({
      where: status ? { status } : undefined,
      orderBy: { createdAt: "desc" },
      skip,
      take,
    });
    const viewerAddress = ctx?.viewerAddress ?? null;
    return engagements.map((engagement) =>
      serializeEngagement(
        engagement,
        canRevealCompany(engagement, viewerAddress),
      ),
    );
  }

  @Query(() => GraphqlEngagement, { nullable: true })
  async engagement(
    @Args("id") id: string,
    @Context() ctx?: GraphqlContext,
  ): Promise<GraphqlEngagement | null> {
    const engagement = await this.prisma.engagement.findUnique({
      where: { id },
    });
    if (!engagement) return null;
    const viewerAddress = ctx?.viewerAddress ?? null;
    return serializeEngagement(
      engagement,
      canRevealCompany(engagement, viewerAddress),
    );
  }

  @Query(() => [GraphqlMilestone])
  async milestones(
    @Args("engagementId", { nullable: true }) engagementId?: string,
  ): Promise<GraphqlMilestone[]> {
    const milestones = await this.prisma.milestone.findMany({
      where: engagementId ? { engagementId } : undefined,
      orderBy: [{ engagementId: "asc" }, { milestoneIndex: "asc" }],
    });
    return milestones.map(serializeMilestone);
  }
}
