-- Nivibox: 011_stripe_badge_payments.sql   (Assignment 8: Stripe SANDBOX payments, official profile badge)
--
--   payment_transactions   one row per Checkout attempt (one Stripe Checkout
--                          Session). Amounts are integer MINOR units (cents)
--                          with an ISO 4217 currency code. Status moves:
--                            pending -> paid | failed | expired
--                            paid    -> partially_refunded | refunded
--                          and a paid row never goes back to pending/failed/expired.
--   stripe_webhook_events  every VERIFIED Stripe event processed, keyed by the
--                          Stripe event id: a second delivery of the same event
--                          is recognised and ignored. No raw bodies are stored.
--   user_badges            the entitlement. At most one row per user and badge
--                          type; revoked_at is set when its payment is fully
--                          refunded. A later purchase re-activates the same row
--                          (the old payment stays in payment_transactions).
--
-- Payment data is NOT kept in audit_logs, and never card numbers, CVC or raw
-- webhook payloads. users rows referenced here cannot be deleted (RESTRICT):
-- the payment ledger must outlive account edits.
--
-- users.id is INTEGER in this schema, so user_id columns are INTEGER too.
--
-- Run ONCE, after 010. Undo with 011_stripe_badge_payments.down.sql.

BEGIN;

CREATE TABLE payment_transactions (
    id                          bigint      GENERATED ALWAYS AS IDENTITY,
    user_id                     integer     NOT NULL,
    product_code                text        NOT NULL,
    amount_minor                bigint      NOT NULL,
    currency                    char(3)     NOT NULL,
    status                      text        NOT NULL DEFAULT 'pending',
    stripe_checkout_session_id  text,
    stripe_payment_intent_id    text,
    checkout_expires_at         timestamptz,
    failure_code                text,
    failure_message             text,
    refunded_minor              bigint      NOT NULL DEFAULT 0,
    created_at                  timestamptz NOT NULL DEFAULT now(),
    updated_at                  timestamptz NOT NULL DEFAULT now(),
    paid_at                     timestamptz,
    refunded_at                 timestamptz,
    CONSTRAINT pk_payment_transactions PRIMARY KEY (id),
    CONSTRAINT fk_payment_transactions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT,
    CONSTRAINT uq_payment_checkout_session UNIQUE (stripe_checkout_session_id),
    CONSTRAINT uq_payment_payment_intent UNIQUE (stripe_payment_intent_id),
    CONSTRAINT chk_payment_product CHECK (product_code IN ('official_badge')),
    CONSTRAINT chk_payment_amount CHECK (amount_minor > 0),
    CONSTRAINT chk_payment_currency CHECK (currency ~ '^[A-Z]{3}$'),
    CONSTRAINT chk_payment_status CHECK (status IN ('pending', 'paid', 'failed', 'expired', 'partially_refunded', 'refunded')),
    CONSTRAINT chk_payment_refund_range CHECK (refunded_minor >= 0 AND refunded_minor <= amount_minor),
    CONSTRAINT chk_payment_paid_has_time CHECK (status NOT IN ('paid', 'partially_refunded', 'refunded') OR paid_at IS NOT NULL),
    CONSTRAINT chk_payment_refund_status CHECK (
        (status = 'refunded' AND refunded_minor = amount_minor) OR
        (status = 'partially_refunded' AND refunded_minor > 0 AND refunded_minor < amount_minor) OR
        (status NOT IN ('refunded', 'partially_refunded') AND refunded_minor = 0)),
    CONSTRAINT chk_payment_failure_message_length CHECK (failure_message IS NULL OR char_length(failure_message) <= 300),
    CONSTRAINT chk_payment_failure_code_length CHECK (failure_code IS NULL OR char_length(failure_code) <= 64)
);

-- At most ONE open checkout per user and product: repeat clicks reuse it.
CREATE UNIQUE INDEX one_pending_payment_per_user_product
    ON payment_transactions (user_id, product_code) WHERE status = 'pending';
CREATE INDEX idx_payment_transactions_user_created ON payment_transactions (user_id, created_at DESC);
CREATE INDEX idx_payment_transactions_status_created ON payment_transactions (status, created_at DESC);
CREATE INDEX idx_payment_transactions_created ON payment_transactions (created_at DESC);

CREATE TABLE stripe_webhook_events (
    stripe_event_id         text        NOT NULL,
    event_type              text        NOT NULL,
    payment_transaction_id  bigint,
    outcome                 text        NOT NULL DEFAULT 'received',
    processed_at            timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_stripe_webhook_events PRIMARY KEY (stripe_event_id),
    CONSTRAINT fk_stripe_events_payment FOREIGN KEY (payment_transaction_id)
        REFERENCES payment_transactions (id) ON DELETE RESTRICT,
    CONSTRAINT chk_stripe_event_id CHECK (stripe_event_id ~ '^evt_[A-Za-z0-9_]{1,250}$'),
    CONSTRAINT chk_stripe_event_outcome_length CHECK (char_length(outcome) <= 64)
);
CREATE INDEX idx_stripe_webhook_events_payment ON stripe_webhook_events (payment_transaction_id, processed_at);

CREATE TABLE user_badges (
    user_id                 integer     NOT NULL,
    badge_type              text        NOT NULL,
    payment_transaction_id  bigint      NOT NULL,
    granted_at              timestamptz NOT NULL DEFAULT now(),
    revoked_at              timestamptz,
    CONSTRAINT pk_user_badges PRIMARY KEY (user_id, badge_type),
    CONSTRAINT uq_user_badges_payment UNIQUE (payment_transaction_id),
    CONSTRAINT fk_user_badges_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT,
    CONSTRAINT fk_user_badges_payment FOREIGN KEY (payment_transaction_id)
        REFERENCES payment_transactions (id) ON DELETE RESTRICT,
    CONSTRAINT chk_user_badges_type CHECK (badge_type IN ('official_badge')),
    CONSTRAINT chk_user_badges_revoked_after_grant CHECK (revoked_at IS NULL OR revoked_at >= granted_at)
);

COMMIT;
