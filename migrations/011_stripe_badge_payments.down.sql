-- Nivibox: 011_stripe_badge_payments.down.sql
-- Undoes 011_stripe_badge_payments.sql. DATA LOSS: every recorded sandbox
-- payment, processed webhook event and badge grant is removed.

BEGIN;

DROP TABLE user_badges;
DROP TABLE stripe_webhook_events;
DROP TABLE payment_transactions;

COMMIT;
