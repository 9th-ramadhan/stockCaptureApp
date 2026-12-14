USE stock_capture_db;

-- ============================================================================
-- MIGRASI 05: KOLOM SINKRONISASI STATUS ORDER (trade_orders <-> /trade/order)
-- ============================================================================

SET @dbname = DATABASE();
SET @tablename = "trade_orders";

-- 1. Tambah kolom price_average setelah price
SET @columnname = "price_average";
SET @preparedStatement = (SELECT IF(
  (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE (table_name = @tablename) AND (table_schema = @dbname) AND (column_name = @columnname)
  ) > 0,
  "SELECT 1",
  "ALTER TABLE trade_orders ADD COLUMN price_average DECIMAL(12, 3) DEFAULT NULL AFTER price"
));
PREPARE alterIfNotExists FROM @preparedStatement;
EXECUTE alterIfNotExists;
DEALLOCATE PREPARE alterIfNotExists;

-- 2. Tambah kolom lot_done setelah lot
SET @columnname = "lot_done";
SET @preparedStatement = (SELECT IF(
  (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE (table_name = @tablename) AND (table_schema = @dbname) AND (column_name = @columnname)
  ) > 0,
  "SELECT 1",
  "ALTER TABLE trade_orders ADD COLUMN lot_done INT UNSIGNED NOT NULL DEFAULT 0 AFTER lot"
));
PREPARE alterIfNotExists FROM @preparedStatement;
EXECUTE alterIfNotExists;
DEALLOCATE PREPARE alterIfNotExists;

-- 3. Tambah kolom lot_open setelah lot_done
SET @columnname = "lot_open";
SET @preparedStatement = (SELECT IF(
  (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE (table_name = @tablename) AND (table_schema = @dbname) AND (column_name = @columnname)
  ) > 0,
  "SELECT 1",
  "ALTER TABLE trade_orders ADD COLUMN lot_open INT UNSIGNED NOT NULL DEFAULT 0 AFTER lot_done"
));
PREPARE alterIfNotExists FROM @preparedStatement;
EXECUTE alterIfNotExists;
DEALLOCATE PREPARE alterIfNotExists;

-- 4. Tambah kolom amount_matched setelah estimated_amount
SET @columnname = "amount_matched";
SET @preparedStatement = (SELECT IF(
  (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE (table_name = @tablename) AND (table_schema = @dbname) AND (column_name = @columnname)
  ) > 0,
  "SELECT 1",
  "ALTER TABLE trade_orders ADD COLUMN amount_matched DECIMAL(18, 2) NOT NULL DEFAULT 0.00 AFTER estimated_amount"
));
PREPARE alterIfNotExists FROM @preparedStatement;
EXECUTE alterIfNotExists;
DEALLOCATE PREPARE alterIfNotExists;

-- 5. Tambah kolom fee setelah amount_matched
SET @columnname = "fee";
SET @preparedStatement = (SELECT IF(
  (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE (table_name = @tablename) AND (table_schema = @dbname) AND (column_name = @columnname)
  ) > 0,
  "SELECT 1",
  "ALTER TABLE trade_orders ADD COLUMN fee DECIMAL(18, 2) NOT NULL DEFAULT 0.00 AFTER amount_matched"
));
PREPARE alterIfNotExists FROM @preparedStatement;
EXECUTE alterIfNotExists;
DEALLOCATE PREPARE alterIfNotExists;

-- 6. Tambah kolom synced_at setelah executed_at
SET @columnname = "synced_at";
SET @preparedStatement = (SELECT IF(
  (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE (table_name = @tablename) AND (table_schema = @dbname) AND (column_name = @columnname)
  ) > 0,
  "SELECT 1",
  "ALTER TABLE trade_orders ADD COLUMN synced_at DATETIME DEFAULT NULL AFTER executed_at"
));
PREPARE alterIfNotExists FROM @preparedStatement;
EXECUTE alterIfNotExists;
DEALLOCATE PREPARE alterIfNotExists;

-- 7. Tambah index pada stockbit_order_id untuk lookup cepat saat sync/amend/cancel
SET @indexname = "idx_trade_stockbit_order_id";
SET @preparedStatement = (SELECT IF(
  (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
    WHERE (table_name = @tablename) AND (table_schema = @dbname) AND (index_name = @indexname)
  ) > 0,
  "SELECT 1",
  "ALTER TABLE trade_orders ADD INDEX idx_trade_stockbit_order_id (stockbit_order_id)"
));
PREPARE alterIfNotExists FROM @preparedStatement;
EXECUTE alterIfNotExists;
DEALLOCATE PREPARE alterIfNotExists;
