import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("listing route tenant and ownership contract", () => {
  const source = readFileSync(resolve(process.cwd(), "src/listings/routes.ts"), "utf8");

  it("keeps public listing catalog reads unauthenticated", () => {
    expect(source).toContain('app.get("/listings", async (request, reply) => {');
    expect(source).toContain('app.get("/listings/:id", async (request, reply) => {');
    expect(source).toContain('app.get("/listings/:id/images", async (request, reply) => {');
  });

  it("keeps write and owner listing routes authenticated", () => {
    expect(source).toContain('app.get("/listings/my", { preHandler: authenticate }');
    expect(source).toContain('app.post("/listings", { preHandler: authenticate }');
    expect(source).toContain('app.post("/listings/:id/images/signature", { preHandler: authenticate }');
    expect(source).toContain('app.post("/listings/:id/images", { preHandler: authenticate }');
  });

  it("creates listings in pending state and resolves optional organization context", () => {
    expect(source).toContain("resolveOptionalOrganizationContext");
    expect(source).toContain('status: "PENDING"');
    expect(source).toContain("organizationId: organizationMembership?.organizationId");
    expect(source).toContain('return reply.code(403).send({ error: "Invalid organization context." })');
  });

  it("keeps public reads constrained to active live non-deleted listings", () => {
    expect(source).toContain("function activeLiveListingWhere()");
    expect(source).toContain('status: "LIVE" as const');
    expect(source).toContain("deletedAt: null");
    expect(source).toContain("OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]");
    expect(source.match(/\.\.\.activeLiveListingWhere\(\)/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
  });

  it("requires listing ownership before image mutation operations", () => {
    expect(source).toContain('Only the listing owner can upload images.');
    expect(source).toContain('Only the listing owner can add images.');
  });

  it("requires organization access before image signature and image create operations", () => {
    expect(source.match(/requireListingOrganizationAccess/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(source.match(/Invalid organization context/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });

  it("keeps image count bounded and cover-image replacement deterministic", () => {
    expect(source).toContain("Maximum 10 images per listing.");
    expect(source).toContain("updateMany");
    expect(source).toContain("isCover: false");
  });

  it("keeps Cloudinary signing server-side only", () => {
    expect(source).toContain("CLOUDINARY_CLOUD_NAME");
    expect(source).toContain("CLOUDINARY_API_SECRET");
    expect(source).toContain('crypto.createHash("sha1")');
    expect(source).toContain("uploadUrl");
  });
  it("uses Level 2+ verification for verifiedOnly filtering", () => {
    expect(source).toContain("verificationLevel: { gte: 2 }");
    expect(source).toContain("isSuspended: false");
    expect(source).not.toContain('verificationStatusCached: "VERIFIED"');
  });

  it("projects seller verification cache fields into listing and storefront reads", () => {
    expect(source.match(/verificationStatusCached: true/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(source.match(/trustLastSyncedAt: true/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(source).toContain('verificationStatus: seller.verificationStatusCached ?? "Verification Pending"');
    expect(source).toContain('verificationStatus: listing.seller.verificationStatusCached ?? "Verification Pending"');
  });

  it("excludes expired LIVE listings from all public listing surfaces", () => {
    expect(source).toContain("function activeLiveListingWhere()");
    expect(source).toContain("OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]");
    expect(source.match(/\.\.\.activeLiveListingWhere\(\)/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
  });

  it("assigns a default expiry when creating listings", () => {
    expect(source).toContain("function defaultListingExpiresAt(): Date");
    expect(source).toContain("30 * 24 * 60 * 60 * 1000");
    expect(source).toContain("expiresAt: defaultListingExpiresAt()");
  });

  it("keeps WhispeRM internal listing import service-to-service only", () => {
    expect(source).toContain('app.post("/internal/whisperm/listings", async (request, reply) => {');
    expect(source).toContain('request.headers["x-whisperm-internal-key"]');
    expect(source).toContain("WHISPERM_INTERNAL_API_KEY");
    expect(source).toContain("hasValidWhispermInternalKey");
    expect(source).toContain('action: "WHISPERM_LISTING_IMPORTED"');
    expect(source).toContain('source: "whisperm.integration"');
  });

  it("imports WhispeRM listings as pending listings with optional images", () => {
    expect(source).toContain("whispermImportedListingSchema");
    expect(source).toContain("renderSellerId: z.string().uuid()");
    expect(source).toContain("sourceCaptureId: z.string().min(1).max(100)");
    expect(source).toContain("sourceDraftInventoryId: z.string().min(1).max(100)");
    expect(source).toContain('status: "PENDING"');
    expect(source).toContain("expiresAt: defaultListingExpiresAt()");
    expect(source).toContain("cloudinaryId: `whisperm-import:${parsed.data.sourceDraftInventoryId}:${index}`");
    expect(source).toContain("isCover: index === 0");
  });

});
