-- CreateTable
CREATE TABLE "Import" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "activeShop" TEXT,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "fileName" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "locationName" TEXT NOT NULL,
    "snapshotId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "ImportRow" (
    "importId" TEXT NOT NULL,
    "line" INTEGER NOT NULL,
    "sku" TEXT NOT NULL,
    "price" TEXT NOT NULL,
    "compareAtPrice" TEXT NOT NULL,
    "quantity" TEXT NOT NULL,
    "result" TEXT,
    "problem" TEXT,
    "stockProblem" TEXT,
    "variantId" TEXT,
    "productId" TEXT,
    "inventoryItemId" TEXT,
    "priceChange" TEXT,
    "compareChange" TEXT,
    "quantityChange" TEXT,

    PRIMARY KEY ("importId", "line"),
    CONSTRAINT "ImportRow_importId_fkey" FOREIGN KEY ("importId") REFERENCES "Import" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "Import_activeShop_key" ON "Import"("activeShop");

-- CreateIndex
CREATE INDEX "Import_shop_createdAt_idx" ON "Import"("shop", "createdAt");

-- CreateIndex
CREATE INDEX "ImportRow_importId_result_line_idx" ON "ImportRow"("importId", "result", "line");

