USE stock_capture_db;

-- ============================================================================
-- MIGRASI 03: STAGING ORDERBOOK REAL-TIME & RINGKASAN SESI ORDERBOOK
-- ============================================================================

-- 1. Tabel Staging Orderbook (denormalized, TANPA Foreign Key ke capture_sessions)
--    Dirancang untuk menampung sampling streaming 30 detik agar aman di-TRUNCATE
--    setelah ETL agregasi tanpa mengganggu capture_sessions maupun broker_summaries.
CREATE TABLE IF NOT EXISTS stg_orderbook_entries (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    stock_code VARCHAR(10) NOT NULL,
    trade_date DATE NOT NULL,
    market_session ENUM('SESSION_1', 'SESSION_2', 'POST_CLOSING', 'AFTER_HOURS') NOT NULL,
    last_price INT UNSIGNED DEFAULT NULL,
    price_change_pct DECIMAL(6, 2) DEFAULT NULL,
    level_order TINYINT UNSIGNED NOT NULL,
    bid_freq INT UNSIGNED DEFAULT 0,
    bid_lot BIGINT UNSIGNED DEFAULT 0,
    bid_price INT UNSIGNED DEFAULT NULL,
    offer_price INT UNSIGNED DEFAULT NULL,
    offer_lot BIGINT UNSIGNED DEFAULT 0,
    offer_freq INT UNSIGNED DEFAULT 0,
    captured_at DATETIME NOT NULL,
    INDEX idx_stg_agg (stock_code, trade_date, market_session, captured_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 2. Tabel Final Ringkasan Sesi Orderbook (Agregasi per emiten, tanggal, dan sesi)
CREATE TABLE IF NOT EXISTS orderbook_session_summaries (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    stock_code VARCHAR(10) NOT NULL,
    trade_date DATE NOT NULL,
    market_session ENUM('SESSION_1', 'SESSION_2', 'POST_CLOSING', 'AFTER_HOURS') NOT NULL,
    open_price INT UNSIGNED DEFAULT NULL,
    high_price INT UNSIGNED DEFAULT NULL,
    low_price INT UNSIGNED DEFAULT NULL,
    close_price INT UNSIGNED DEFAULT NULL,
    avg_spread DECIMAL(10, 2) DEFAULT 0.00,
    avg_total_bid_lot DECIMAL(18, 2) DEFAULT 0.00,
    avg_total_offer_lot DECIMAL(18, 2) DEFAULT 0.00,
    bid_offer_ratio DECIMAL(8, 4) DEFAULT 0.0000,
    snapshot_count INT UNSIGNED DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_ob_summary (stock_code, trade_date, market_session),
    INDEX idx_ob_summary_date (trade_date, stock_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
