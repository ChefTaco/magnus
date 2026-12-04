-- Records which Hermes installation first captured a registry skill. A capture from any other
-- installation must build on the current published revision, and every capture waits for an
-- administrator before it reaches another installation.
CREATE TABLE "hermes_registry_slug_owners" (
    "kind" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "installationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hermes_registry_slug_owners_pkey" PRIMARY KEY ("kind", "slug")
);

CREATE INDEX "hermes_registry_slug_owners_installationId_idx" ON "hermes_registry_slug_owners"("installationId");

-- Existing skills belong to the installation that captured their first revision. A skill first
-- published by a person has no owner. Existing revisions and targets are not changed.
INSERT INTO "hermes_registry_slug_owners" ("kind", "slug", "installationId", "createdAt")
SELECT first."kind", first."slug", substr(first."publishedBy", 6), first."createdAt"
FROM (
    SELECT DISTINCT ON ("kind", "slug") "kind", "slug", "publishedBy", "createdAt"
    FROM "hermes_registry_revisions"
    WHERE "kind" = 'skill'
    ORDER BY "kind", "slug", "revision" ASC
) AS first
WHERE first."publishedBy" LIKE 'node:_%';
