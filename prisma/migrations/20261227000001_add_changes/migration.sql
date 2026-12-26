-- AlterTable
ALTER TABLE "ImportRow" ADD COLUMN "priceError" TEXT;
ALTER TABLE "ImportRow" ADD COLUMN "stockError" TEXT;
ALTER TABLE "ImportRow" ADD COLUMN "stockKey" TEXT;

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Import" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "activeShop" TEXT,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "fileName" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "locationName" TEXT NOT NULL,
    "snapshotId" TEXT,
    "pricesId" TEXT,
    "pricesDone" BOOLEAN NOT NULL DEFAULT false,
    "stockId" TEXT,
    "stockDone" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_Import" ("activeShop", "createdAt", "error", "fileName", "id", "locationId", "locationName", "shop", "snapshotId", "status") SELECT "activeShop", "createdAt", "error", "fileName", "id", "locationId", "locationName", "shop", "snapshotId", "status" FROM "Import";
DROP TABLE "Import";
ALTER TABLE "new_Import" RENAME TO "Import";
CREATE UNIQUE INDEX "Import_activeShop_key" ON "Import"("activeShop");
CREATE INDEX "Import_shop_createdAt_idx" ON "Import"("shop", "createdAt");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

