-- AlterTable
ALTER TABLE `product` ADD COLUMN `brandId` VARCHAR(191) NULL,
    ADD COLUMN `categorySlug` VARCHAR(80) NULL;

-- CreateTable
CREATE TABLE `category` (
    `slug` VARCHAR(80) NOT NULL,
    `name` VARCHAR(100) NOT NULL,

    UNIQUE INDEX `category_name_key`(`name`),
    PRIMARY KEY (`slug`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `categorybrand` (
    `id` VARCHAR(191) NOT NULL,
    `categorySlug` VARCHAR(80) NOT NULL,
    `name` VARCHAR(100) NOT NULL,

    UNIQUE INDEX `categorybrand_categorySlug_name_key`(`categorySlug`, `name`),
    UNIQUE INDEX `categorybrand_categorySlug_id_key`(`categorySlug`, `id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `product_categorySlug_brandId_idx` ON `product`(`categorySlug`, `brandId`);

-- AddForeignKey
ALTER TABLE `categorybrand` ADD CONSTRAINT `categorybrand_categorySlug_fkey` FOREIGN KEY (`categorySlug`) REFERENCES `category`(`slug`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `product` ADD CONSTRAINT `product_categorySlug_fkey` FOREIGN KEY (`categorySlug`) REFERENCES `category`(`slug`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `product` ADD CONSTRAINT `product_categorySlug_brandId_fkey` FOREIGN KEY (`categorySlug`, `brandId`) REFERENCES `categorybrand`(`categorySlug`, `id`) ON DELETE RESTRICT ON UPDATE RESTRICT;


INSERT INTO `category` (`slug`, `name`) VALUES
    ('electronics', 'Electronics'),
    ('fashion', 'Fashion'),
    ('groceries', 'Groceries');
