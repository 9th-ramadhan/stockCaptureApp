USE stock_capture_db;

-- ============================================================================
-- MIGRASI 04: LOG RIWAYAT ORDER JUAL BELI SAHAM STOCKBIT
-- ============================================================================

CREATE TABLE IF NOT EXISTS trade_orders (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    account_type ENUM('VIRTUAL', 'REAL', 'UNKNOWN') NOT NULL DEFAULT 'UNKNOWN',
    side ENUM('BUY', 'SELL') NOT NULL,
    stock_code VARCHAR(10) NOT NULL,
    price INT UNSIGNED NOT NULL,
    lot INT UNSIGNED NOT NULL,
    estimated_amount DECIMAL(18, 2) DEFAULT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'SUBMITTED',
    stockbit_order_id VARCHAR(64) DEFAULT NULL,
    broker_message VARCHAR(500) DEFAULT NULL,
    market_session ENUM('SESSION_1', 'SESSION_2', 'POST_CLOSING', 'AFTER_HOURS') NOT NULL DEFAULT 'AFTER_HOURS',
    raw_response JSON DEFAULT NULL,
    executed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_trade_stock_time (stock_code, executed_at),
    INDEX idx_trade_account_time (account_type, executed_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
