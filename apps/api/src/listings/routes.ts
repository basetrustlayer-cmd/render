import crypto from "node:crypto";
import { createTrustLayerClient } from "@render/trustlayer-sdk";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../database/client.js";
import { getSellerListingQuota } from "../billing/listing-quota.js";
import { authenticate, requireAuthUser } from "../auth/middleware.js";
import { writeAuditLog } from "../audit/log.js";
import { resolveOptionalOrganizationContext, requireListingOrganizationAccess } from "../organizations/context.js";
import { buildDashboardListingsWhere, createDashboardListingsResponse } from "./dashboard-listings.js";

const listListingsQuerySchema = z.object({
  verifiedOnly: z.coerce.boolean().optional(),
  q: z.string().trim().max(100).optional(),
  category: z.enum([
    "VEHICLES",
    "REAL_ESTATE",
    "ELECTRONICS",
    "JOBS",
    "SERVICES",
    "FASHION"
  ]).optional(),
  locationRegion: z.string().trim().max(100).optional(),
  sort: z.enum([
    "newest",
    "price_asc",
    "price_desc"
  ]).default("newest")
});

const createListingSchema = z.object({
  title: z.string().min(3).max(200),
  description: z.string().optional(),
  price: z.number().positive(),
  priceUnit: z.string().max(20).optional(),
  category: z.enum(["VEHICLES", "REAL_ESTATE", "ELECTRONICS", "JOBS", "SERVICES", "FASHION"]),
  condition: z.enum(["NEW", "LIKE_NEW", "GOOD", "FAIR"]).optional(),
  locationRegion: z.string().max(100).optional()
});

const listingImageParamsSchema = z.object({
  id: z.string().uuid()
});

const createListingImageSchema = z.object({
  url: z.string().url(),
  cloudinaryId: z.string().min(1).max(200),
  isCover: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(20).optional()
});

const whispermImportedListingSchema = z.object({
  renderSellerId: z.string().uuid(),
  title: z.string().min(3).max(200),
  description: z.string().max(5000).optional(),
  price: z.coerce.number().positive(),
  priceUnit: z.string().max(20).optional(),
  category: z.enum(["VEHICLES", "REAL_ESTATE", "ELECTRONICS", "JOBS", "SERVICES", "FASHION"]),
  condition: z.enum(["NEW", "LIKE_NEW", "GOOD", "FAIR"]).optional(),
  locationRegion: z.string().max(100).optional(),
  images: z.array(z.string().url()).max(10).optional(),
  sourceCaptureId: z.string().min(1).max(100),
  sourceDraftInventoryId: z.string().min(1).max(100)
});

function getFirstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function hasValidWhispermInternalKey(value: string | undefined): boolean {
  const expected = process.env.WHISPERM_INTERNAL_API_KEY;
  if (!expected || !value) return false;

  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(value);
  return expectedBuffer.length === actualBuffer.length && crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

function getTrustLayerClient() {
  const apiKey = process.env.TRUSTLAYER_API_KEY;
  const baseUrl = process.env.TRUSTLAYER_API_URL;
  if (!apiKey || !baseUrl) throw new Error("TrustLayer listing risk credentials are required.");
  return createTrustLayerClient({ apiKey, baseUrl, maxRetries: 3, timeoutMs: 10_000 });
}

function mapListingRiskDecisionToStatus(
  decision: "APPROVED" | "MANUAL_REVIEW" | "REJECTED"
): "LIVE" | "MANUAL_REVIEW" | "REJECTED" {
  if (decision === "APPROVED") return "LIVE";
  if (decision === "MANUAL_REVIEW") return "MANUAL_REVIEW";
  return "REJECTED";
}

function activeLiveListingWhere() {
  return {
    status: "LIVE" as const,
    deletedAt: null,
    OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
  };
}

function defaultListingExpiresAt(): Date {
  return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
}

const updateListingSchema = z.object({
  title: z.string().min(3).max(120).optional(),
  description: z.string().min(10).max(5000).optional(),
  price: z.coerce.number().positive().optional(),
  priceUnit: z.string().max(20).optional(),
  category: z.enum(["VEHICLES", "REAL_ESTATE", "ELECTRONICS", "JOBS", "SERVICES", "FASHION"]).optional(),
  condition: z.enum(["NEW", "LIKE_NEW", "GOOD", "FAIR"]).optional(),
  locationRegion: z.string().min(2).max(120).optional()
}).refine((value) => Object.keys(value).length > 0, {
  message: "At least one listing field is required."
});

const listingInclude = {
  images: {
    orderBy: [{ isCover: "desc" as const }, { sortOrder: "asc" as const }, { createdAt: "asc" as const }]
  },
  seller: {
    select: {
      verificationLevel: true,
      verificationStatusCached: true,
      trustScore: true,
      trustTier: true,
      trustBadgeCached: true,
      trustLastSyncedAt: true
    }
  }
};

// â”€â”€â”€ Verification level constants â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Level 0: browse only â€” cannot post listings
// Level 1: phone verified â€” can post listings, message sellers
// Level 2: Ghana Card â€” required for Safe Deal (buyer and seller)
const LISTING_MIN_VERIFICATION_LEVEL = 1;

// UX-012: categories where trust verification is especially important
const HIGH_VALUE_CATEGORIES = new Set(["VEHICLES", "REAL_ESTATE"]);

export async function registerListingRoutes(app: FastifyInstance): Promise<void> {
  app.get("/listings", async (request, reply) => {
    const query = listListingsQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "Invalid listings query." });

    const orderBy =
      query.data.sort === "price_asc" ? { price: "asc" as const }
      : query.data.sort === "price_desc" ? { price: "desc" as const }
      : { createdAt: "desc" as const };

    const listings = await prisma.listing.findMany({
      where: {
        ...activeLiveListingWhere(),
        ...(query.data.q ? { OR: [{ title: { contains: query.data.q } }, { description: { contains: query.data.q } }] } : {}),
        ...(query.data.category ? { category: query.data.category } : {}),
        ...(query.data.locationRegion ? { locationRegion: { contains: query.data.locationRegion } } : {}),
        ...(query.data.verifiedOnly ? { seller: { verificationLevel: { gte: 2 }, isSuspended: false } } : {})
      },
      select: {
        id: true, sellerId: true, title: true, description: true,
        price: true, priceUnit: true, category: true, condition: true,
        locationRegion: true, createdAt: true,
        images: {
          orderBy: [{ isCover: "desc" as const }, { sortOrder: "asc" as const }, { createdAt: "asc" as const }],
          select: { id: true, url: true, isCover: true }
        },
        seller: { select: { verificationLevel: true, verificationStatusCached: true, trustScore: true, trustTier: true } }
      },
      orderBy
    });

    return { listings };
  });

  app.get("/listings/my", { preHandler: authenticate }, async (request) => {
    const authUser = requireAuthUser(request);
    const listings = await prisma.listing.findMany({
      where: buildDashboardListingsWhere({ sellerId: authUser.userId }),
      include: listingInclude,
      orderBy: { createdAt: "desc" },
      take: 50
    });
    return createDashboardListingsResponse(listings);
  });

  app.get("/sellers/:id", async (request, reply) => {
    const paramsSchema = z.object({ id: z.string().uuid() });
    const parsed = paramsSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid seller ID." });

    const seller = await prisma.user.findUnique({
      where: { id: parsed.data.id },
      select: {
        id: true, verificationLevel: true, verificationStatusCached: true,
        trustScore: true, trustTier: true, trustBadgeCached: true, trustLastSyncedAt: true,
        isBusiness: true, isSuspended: true, createdAt: true,
        _count: { select: { listings: true, reviewsReceived: true, sales: true } }
      }
    });

    if (!seller || seller.isSuspended) return reply.code(404).send({ error: "Seller not found." });

    return {
      seller: {
        id: seller.id,
        displayName: seller.isBusiness ? "Verified Business Seller" : "Verified Render Seller",
        verificationLevel: seller.verificationLevel,
        verificationStatus: seller.verificationStatusCached ?? "Verification Pending",
        trustScore: seller.trustScore,
        trustTier: seller.trustTier,
        trustBadge: seller.trustBadgeCached,
        trustLastSyncedAt: seller.trustLastSyncedAt,
        reviewCount: seller._count.reviewsReceived,
        safeDealRequestCount: seller._count.sales,
        activeListings: seller._count.listings,
        memberSince: seller.createdAt
      }
    };
  });

  app.get("/sellers/:id/listings", async (request, reply) => {
    const paramsSchema = z.object({ id: z.string().uuid() });
    const parsed = paramsSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid seller ID." });

    const listings = await prisma.listing.findMany({
      where: { sellerId: parsed.data.id, ...activeLiveListingWhere(), seller: { isSuspended: false } },
      select: {
        id: true, sellerId: true, title: true, description: true,
        price: true, priceUnit: true, category: true, condition: true,
        locationRegion: true, createdAt: true,
        images: {
          orderBy: [{ isCover: "desc" as const }, { sortOrder: "asc" as const }, { createdAt: "asc" as const }],
          select: { id: true, url: true, isCover: true }
        },
        seller: { select: { verificationLevel: true, verificationStatusCached: true, trustScore: true, trustTier: true } }
      },
      orderBy: { createdAt: "desc" }
    });

    return { listings };
  });

  app.get("/sellers/:id/reviews", async (request, reply) => {
    const paramsSchema = z.object({ id: z.string().uuid() });
    const parsed = paramsSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid seller ID." });

    const seller = await prisma.user.findUnique({ where: { id: parsed.data.id }, select: { id: true, isSuspended: true } });
    if (!seller || seller.isSuspended) return reply.code(404).send({ error: "Seller not found." });

    const reviews = await prisma.review.findMany({
      where: { revieweeId: parsed.data.id },
      select: { id: true, rating: true, body: true, createdAt: true, reviewer: { select: { id: true, isBusiness: true } } },
      orderBy: { createdAt: "desc" },
      take: 10
    });

    const aggregate = await prisma.review.aggregate({
      where: { revieweeId: parsed.data.id },
      _avg: { rating: true },
      _count: { rating: true }
    });

    return {
      summary: { averageRating: aggregate._avg.rating, reviewCount: aggregate._count.rating, source: "RENDER_BUYER_REVIEWS" },
      reviews: reviews.map((r) => ({
        id: r.id, rating: r.rating, body: r.body, createdAt: r.createdAt,
        reviewer: { id: r.reviewer.id, displayName: r.reviewer.isBusiness ? "Verified Business Buyer" : "Verified Render Buyer" }
      }))
    };
  });

  app.get("/listings/:id", async (request, reply) => {
    const paramsSchema = z.object({ id: z.string().uuid() });
    const parsed = paramsSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid listing ID." });

    const listing = await prisma.listing.findFirst({
      where: { id: parsed.data.id, ...activeLiveListingWhere() },
      include: {
        images: { orderBy: [{ isCover: "desc" }, { sortOrder: "asc" }, { createdAt: "asc" }] },
        seller: {
          select: {
            id: true, verificationLevel: true, verificationStatusCached: true,
            trustScore: true, trustTier: true, trustBadgeCached: true, trustLastSyncedAt: true,
            isBusiness: true, whatsappNumber: true, createdAt: true,
            _count: { select: { listings: true, reviewsReceived: true, sales: true } }
          }
        }
      }
    });

    if (!listing) return reply.code(404).send({ error: "Listing not found." });

    const seller = {
      id: listing.seller.id,
      displayName: listing.seller.isBusiness ? "Verified Business Seller" : "Verified Render Seller",
      whatsappNumber: listing.seller.whatsappNumber,
      verificationLevel: listing.seller.verificationLevel,
      verificationStatus: listing.seller.verificationStatusCached ?? "Verification Pending",
      trustScore: listing.seller.trustScore,
      trustTier: listing.seller.trustTier,
      trustBadge: listing.seller.trustBadgeCached,
      trustLastSyncedAt: listing.seller.trustLastSyncedAt,
      reviewCount: listing.seller._count.reviewsReceived,
      safeDealRequestCount: listing.seller._count.sales,
      activeListings: listing.seller._count.listings,
      memberSince: listing.seller.createdAt
    };

    return {
      // UX-012: highValueCategory flag â€” consumed by listing detail page for trust nudge
      listing: {
        ...listing,
        highValueCategory: HIGH_VALUE_CATEGORIES.has(listing.category),
      },
      seller
    };
  });

  // â”€â”€â”€ POST /internal/whisperm/listings â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  app.post("/internal/whisperm/listings", async (request, reply) => {
    const providedKey = getFirstHeaderValue(request.headers["x-whisperm-internal-key"]);
    if (!hasValidWhispermInternalKey(providedKey)) {
      void writeAuditLog({
        request,
        action: "WHISPERM_LISTING_IMPORT_REJECTED",
        entityType: "INTEGRATION",
        metadata: { reason: "INVALID_INTERNAL_KEY" }
      });
      return reply.code(401).send({ error: "Unauthorized" });
    }

    const parsed = whispermImportedListingSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid WhispeRM listing import payload." });

    const seller = await prisma.user.findFirst({
      where: { id: parsed.data.renderSellerId, isSuspended: false },
      select: { id: true }
    });

    if (!seller) return reply.code(404).send({ error: "Render seller not found." });

    const listing = await prisma.listing.create({
      data: {
        title: parsed.data.title,
        description: parsed.data.description,
        price: parsed.data.price,
        priceUnit: parsed.data.priceUnit,
        category: parsed.data.category,
        condition: parsed.data.condition,
        locationRegion: parsed.data.locationRegion,
        sellerId: seller.id,
        status: "PENDING",
        expiresAt: defaultListingExpiresAt(),
        images: parsed.data.images && parsed.data.images.length > 0
          ? {
              create: parsed.data.images.map((url, index) => ({
                url,
                cloudinaryId: `whisperm-import:${parsed.data.sourceDraftInventoryId}:${index}`,
                isCover: index === 0,
                sortOrder: index
              }))
            }
          : undefined
      },
      include: listingInclude
    });

    void writeAuditLog({
      request,
      actorUserId: seller.id,
      action: "WHISPERM_LISTING_IMPORTED",
      entityType: "LISTING",
      entityId: listing.id,
      source: "whisperm.integration",
      metadata: {
        sourceCaptureId: parsed.data.sourceCaptureId,
        sourceDraftInventoryId: parsed.data.sourceDraftInventoryId,
        status: "PENDING",
        imageCount: parsed.data.images?.length ?? 0
      }
    });

    return reply.code(201).send({
      listing: {
        id: listing.id,
        status: listing.status
      }
    });
  });

  // â”€â”€â”€ POST /listings â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  app.post("/listings", { preHandler: authenticate }, async (request, reply) => {
    const authUser = requireAuthUser(request);

    if (authUser.verificationLevel < LISTING_MIN_VERIFICATION_LEVEL) {
      void writeAuditLog({
        request, actorUserId: authUser.userId,
        action: "LISTING_CREATION_BLOCKED_UNVERIFIED", entityType: "USER", entityId: authUser.userId,
        metadata: { verificationLevel: authUser.verificationLevel, requiredLevel: LISTING_MIN_VERIFICATION_LEVEL }
      });
      return reply.code(403).send({
        error: "VERIFICATION_REQUIRED",
        requiredLevel: LISTING_MIN_VERIFICATION_LEVEL,
        currentLevel: authUser.verificationLevel,
        message: "Phone verification is required to create listings.",
        verifyUrl: "/verify"
      });
    }

    const parsed = createListingSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid listing payload." });

    const organizationMembership = await resolveOptionalOrganizationContext({ request, userId: authUser.userId });
    const requestedOrganizationId = request.headers["x-render-organization-id"];
    if (requestedOrganizationId && !organizationMembership) return reply.code(403).send({ error: "Invalid organization context." });

    const quota = await getSellerListingQuota(prisma, {
      sellerId: authUser.userId,
      organizationId: organizationMembership?.organizationId ?? null
    });

    if (!quota.allowed) {
      return reply.code(402).send({
        error: "LISTING_LIMIT_REACHED", upgradeRequired: true,
        message: "Free seller listing limit reached. Upgrade or pay for additional listings.",
        plan: quota.plan,
        usage: { activeListings: quota.activeListings, activeListingLimit: quota.activeListingLimit, remainingListings: quota.remainingListings }
      });
    }

    const seller = await prisma.user.findUnique({ where: { id: authUser.userId }, select: { id: true, trustlayerUserId: true } });
    if (!seller) return reply.code(404).send({ error: "Seller not found." });

    const listing = await prisma.listing.create({
      data: { ...parsed.data, sellerId: authUser.userId, organizationId: organizationMembership?.organizationId, status: "PENDING", expiresAt: defaultListingExpiresAt() },
      include: listingInclude
    });

    void writeAuditLog({
      request, actorUserId: authUser.userId, organizationId: organizationMembership?.organizationId,
      action: "LISTING_CREATED", entityType: "LISTING", entityId: listing.id,
      metadata: { status: "PENDING", note: "Awaiting cover image upload and publish step (G3)" }
    });

    return reply.code(201).send({
      listing,
      checklistRequired: {
        uploadCoverImage: true, publishListing: true,
        uploadImageUrl: `/listings/${listing.id}/images/signature`,
        publishUrl: `/listings/${listing.id}/publish`
      },
      billing: {
        status: "FREE_PLAN_INCLUDED", planCode: quota.plan.code,
        activeListingLimit: quota.activeListingLimit,
        activeListingsAfterCreate: quota.activeListings + 1,
        currency: quota.plan.currency,
        message: `Free plan listing ${quota.activeListings + 1}/${quota.activeListingLimit} used.`
      }
    });
  });

  // â”€â”€â”€ POST /listings/:id/publish â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  app.post("/listings/:id/publish", { preHandler: authenticate }, async (request, reply) => {
    const authUser = requireAuthUser(request);
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid listing ID." });

    const listing = await prisma.listing.findFirst({
      where: { id: params.data.id, deletedAt: null },
      include: { ...listingInclude, images: true }
    });

    if (!listing) return reply.code(404).send({ error: "Listing not found." });
    if (listing.sellerId !== authUser.userId) return reply.code(403).send({ error: "Only the listing owner can publish this listing." });
    if (listing.status !== "PENDING") {
      return reply.code(409).send({ error: "ALREADY_PUBLISHED", message: `This listing is already ${listing.status.toLowerCase()}.`, currentStatus: listing.status });
    }

    const coverImage = listing.images.find((img) => img.isCover);
    if (!coverImage) {
      return reply.code(422).send({ error: "IMAGE_REQUIRED", message: "At least one cover image is required before publishing your listing.", uploadSignatureUrl: `/listings/${listing.id}/images/signature` });
    }

    const seller = await prisma.user.findUnique({ where: { id: authUser.userId }, select: { id: true, trustlayerUserId: true } });
    if (!seller) return reply.code(404).send({ error: "Seller not found." });

    let riskAssessment: { decision: "APPROVED" | "MANUAL_REVIEW" | "REJECTED"; riskScore: number | null; reasons?: string[]; assessmentId?: string } =
      { decision: "APPROVED", riskScore: null, reasons: [] };

    try {
      const trustLayer = getTrustLayerClient();
      riskAssessment = await trustLayer.assessListingRisk(
        { listingId: listing.id, sellerTlId: seller.trustlayerUserId, title: listing.title, description: listing.description ?? undefined, priceGhs: Number(listing.price), category: listing.category, condition: listing.condition ?? undefined, locationRegion: listing.locationRegion ?? undefined, metadata: { renderListingId: listing.id, renderSellerId: authUser.userId, source: "LISTING_PUBLISH", imageCount: listing.images.length } },
        { correlationId: request.id, idempotencyKey: `listing_risk_publish_${listing.id}` }
      );
    } catch {
      void writeAuditLog({ request, actorUserId: authUser.userId, action: "LISTING_RISK_ASSESSMENT_UNAVAILABLE", entityType: "LISTING", entityId: listing.id, metadata: { source: "LISTING_PUBLISH", fallbackStatus: "LIVE" } });
    }

    const moderatedStatus = mapListingRiskDecisionToStatus(riskAssessment.decision);
    const published = await prisma.listing.update({ where: { id: listing.id }, data: { status: moderatedStatus, fraudRiskScore: riskAssessment.riskScore }, include: listingInclude });

    void writeAuditLog({ request, actorUserId: authUser.userId, action: "LISTING_PUBLISHED", entityType: "LISTING", entityId: listing.id, metadata: { moderatedStatus, riskDecision: riskAssessment.decision, riskScore: riskAssessment.riskScore, riskAssessmentId: riskAssessment.assessmentId, imageCount: listing.images.length } });

    return reply.code(200).send({ listing: published, riskAssessment: { decision: riskAssessment.decision, riskScore: riskAssessment.riskScore, reasons: riskAssessment.reasons ?? [] } });
  });

  app.get("/listings/:id/owner", { preHandler: authenticate }, async (request, reply) => {
    const authUser = requireAuthUser(request);
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid listing ID." });

    const listing = await prisma.listing.findFirst({ where: { id: params.data.id, deletedAt: null }, include: listingInclude });
    if (!listing) return reply.code(404).send({ error: "Listing not found." });
    if (listing.sellerId !== authUser.userId) return reply.code(403).send({ error: "Only the listing owner can view this listing." });

    return reply.send({ listing });
  });

  app.put("/listings/:id", { preHandler: authenticate }, async (request, reply) => {
    const authUser = requireAuthUser(request);
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    const parsed = updateListingSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return reply.code(400).send({ error: "Invalid listing update payload." });

    const listing = await prisma.listing.findFirst({
      where: { id: params.data.id, deletedAt: null },
      select: { id: true, sellerId: true, organizationId: true, title: true, description: true, price: true, category: true, condition: true, locationRegion: true, expiresAt: true, seller: { select: { trustlayerUserId: true } } }
    });

    if (!listing) return reply.code(404).send({ error: "Listing not found." });
    if (listing.sellerId !== authUser.userId) return reply.code(403).send({ error: "Only the listing owner can edit this listing." });

    const proposedListing = {
      title: parsed.data.title ?? listing.title,
      description: parsed.data.description ?? listing.description ?? undefined,
      price: Number(parsed.data.price ?? listing.price),
      category: parsed.data.category ?? listing.category,
      condition: parsed.data.condition ?? listing.condition ?? undefined,
      locationRegion: parsed.data.locationRegion ?? listing.locationRegion ?? undefined
    };

    let riskAssessment: { decision: "APPROVED" | "MANUAL_REVIEW" | "REJECTED"; riskScore: number | null } = { decision: "APPROVED", riskScore: null };

    try {
      const trustLayer = getTrustLayerClient();
      riskAssessment = await trustLayer.assessListingRisk(
        { listingId: listing.id, sellerTlId: listing.seller.trustlayerUserId, title: proposedListing.title, description: proposedListing.description, priceGhs: proposedListing.price, category: proposedListing.category, condition: proposedListing.condition, locationRegion: proposedListing.locationRegion, metadata: { renderListingId: listing.id, renderSellerId: authUser.userId, renderOrganizationId: listing.organizationId ?? null, source: "OWNER_LISTING_UPDATE" } },
        { correlationId: request.id, idempotencyKey: `listing_risk_update_${listing.id}_${request.id}` }
      );
    } catch {
      void writeAuditLog({ request, actorUserId: authUser.userId, organizationId: listing.organizationId, action: "LISTING_RISK_ASSESSMENT_UNAVAILABLE", entityType: "LISTING", entityId: listing.id, metadata: { source: "OWNER_LISTING_UPDATE", fallbackStatus: "LIVE" } });
    }

    const moderatedStatus = mapListingRiskDecisionToStatus(riskAssessment.decision);
    const updated = await prisma.listing.update({ where: { id: listing.id }, data: { ...parsed.data, status: moderatedStatus, fraudRiskScore: riskAssessment.riskScore, expiresAt: listing.expiresAt ?? defaultListingExpiresAt() }, include: listingInclude });

    void writeAuditLog({ request, actorUserId: authUser.userId, organizationId: listing.organizationId, action: "LISTING_UPDATED_BY_OWNER", entityType: "LISTING", entityId: listing.id, metadata: { updatedFields: Object.keys(parsed.data), moderationStatus: moderatedStatus, riskDecision: riskAssessment.decision, riskScore: riskAssessment.riskScore } });

    return { listing: updated };
  });

  app.get("/listings/:id/images", async (request, reply) => {
    const params = listingImageParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid listing ID." });

    const listing = await prisma.listing.findFirst({ where: { id: params.data.id, ...activeLiveListingWhere() }, select: { id: true } });
    if (!listing) return reply.code(404).send({ error: "Listing not found." });

    const images = await prisma.listingImage.findMany({ where: { listingId: listing.id }, orderBy: [{ isCover: "desc" }, { sortOrder: "asc" }, { createdAt: "asc" }] });
    return { images };
  });

  app.post("/listings/:id/images/signature", { preHandler: authenticate }, async (request, reply) => {
    const authUser = requireAuthUser(request);
    const params = listingImageParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid listing ID." });

    const listing = await prisma.listing.findUnique({ where: { id: params.data.id }, select: { id: true, sellerId: true, organizationId: true } });
    if (!listing) return reply.code(404).send({ error: "Listing not found." });
    if (listing.sellerId !== authUser.userId) return reply.code(403).send({ error: "Only the listing owner can upload images." });

    const hasOrganizationAccess = await requireListingOrganizationAccess({ request, userId: authUser.userId, organizationId: listing.organizationId });
    if (!hasOrganizationAccess) return reply.code(403).send({ error: "Invalid organization context." });

    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;
    if (!cloudName || !apiSecret) return reply.code(500).send({ error: "Cloudinary environment variables are required." });

    const timestamp = Math.floor(Date.now() / 1000);
    const folder = `render/listings/${listing.id}`;
    const signaturePayload = `folder=${folder}&timestamp=${timestamp}${apiSecret}`;
    const signature = crypto.createHash("sha1").update(signaturePayload).digest("hex");

    return { cloudName, timestamp, folder, signature, uploadUrl: `https://api.cloudinary.com/v1_1/${cloudName}/image/upload` };
  });

  app.patch("/listings/:id/images/:imageId/cover", { preHandler: authenticate }, async (request, reply) => {
    const authUser = requireAuthUser(request);
    const params = z.object({ id: z.string().uuid(), imageId: z.string().uuid() }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid listing image payload." });

    const listing = await prisma.listing.findFirst({ where: { id: params.data.id, deletedAt: null }, select: { id: true, sellerId: true, organizationId: true } });
    if (!listing) return reply.code(404).send({ error: "Listing not found." });
    if (listing.sellerId !== authUser.userId) return reply.code(403).send({ error: "Only the listing owner can update images." });

    const hasOrganizationAccess = await requireListingOrganizationAccess({ request, userId: authUser.userId, organizationId: listing.organizationId });
    if (!hasOrganizationAccess) return reply.code(403).send({ error: "Invalid organization context." });

    const image = await prisma.listingImage.findFirst({ where: { id: params.data.imageId, listingId: listing.id }, select: { id: true } });
    if (!image) return reply.code(404).send({ error: "Listing image not found." });

    await prisma.$transaction([
      prisma.listingImage.updateMany({ where: { listingId: listing.id }, data: { isCover: false } }),
      prisma.listingImage.update({ where: { id: image.id }, data: { isCover: true, sortOrder: 0 } })
    ]);

    const images = await prisma.listingImage.findMany({ where: { listingId: listing.id }, orderBy: [{ isCover: "desc" }, { sortOrder: "asc" }, { createdAt: "asc" }] });
    return { images };
  });

  app.delete("/listings/:id/images/:imageId", { preHandler: authenticate }, async (request, reply) => {
    const authUser = requireAuthUser(request);
    const params = z.object({ id: z.string().uuid(), imageId: z.string().uuid() }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid listing image ID." });

    const image = await prisma.listingImage.findFirst({
      where: { id: params.data.imageId, listingId: params.data.id },
      include: { listing: { select: { id: true, sellerId: true, organizationId: true } } }
    });

    if (!image) return reply.code(404).send({ error: "Listing image not found." });
    if (image.listing.sellerId !== authUser.userId) return reply.code(403).send({ error: "Only the listing owner can delete images." });

    const hasOrganizationAccess = await requireListingOrganizationAccess({ request, userId: authUser.userId, organizationId: image.listing.organizationId });
    if (!hasOrganizationAccess) return reply.code(403).send({ error: "Invalid organization context." });

    await prisma.listingImage.delete({ where: { id: image.id } });

    if (image.isCover) {
      const nextImage = await prisma.listingImage.findFirst({ where: { listingId: image.listing.id }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] });
      if (nextImage) await prisma.listingImage.update({ where: { id: nextImage.id }, data: { isCover: true } });
    }

    void writeAuditLog({ request, actorUserId: authUser.userId, action: "LISTING_IMAGE_DELETED", entityType: "LISTING", entityId: image.listing.id, metadata: { imageId: image.id } });
    return { ok: true };
  });

  app.post("/listings/:id/images", { preHandler: authenticate }, async (request, reply) => {
    const authUser = requireAuthUser(request);
    const params = listingImageParamsSchema.safeParse(request.params);
    const body = createListingImageSchema.safeParse(request.body);
    if (!params.success) return reply.code(400).send({ error: "Invalid listing ID." });
    if (!body.success) return reply.code(400).send({ error: "Invalid image payload." });

    const listing = await prisma.listing.findUnique({ where: { id: params.data.id }, select: { id: true, sellerId: true, organizationId: true } });
    if (!listing) return reply.code(404).send({ error: "Listing not found." });
    if (listing.sellerId !== authUser.userId) return reply.code(403).send({ error: "Only the listing owner can add images." });

    const hasOrganizationAccess = await requireListingOrganizationAccess({ request, userId: authUser.userId, organizationId: listing.organizationId });
    if (!hasOrganizationAccess) return reply.code(403).send({ error: "Invalid organization context." });

    const imageCount = await prisma.listingImage.count({ where: { listingId: listing.id } });
    if (imageCount >= 10) return reply.code(400).send({ error: "Maximum 10 images per listing." });

    if (body.data.isCover) await prisma.listingImage.updateMany({ where: { listingId: listing.id }, data: { isCover: false } });

    const image = await prisma.listingImage.create({ data: { listingId: listing.id, url: body.data.url, cloudinaryId: body.data.cloudinaryId, isCover: body.data.isCover ?? false, sortOrder: body.data.sortOrder ?? 0 } });

    void writeAuditLog({ request, actorUserId: authUser.userId, action: "LISTING_IMAGE_ADDED", entityType: "LISTING", entityId: listing.id, metadata: { imageId: image.id } });
    return reply.code(201).send({ image });
  });
}
