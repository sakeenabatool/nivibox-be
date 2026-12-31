-- Nivibox: 012_agent_integrations.down.sql
-- Undoes 012_agent_integrations.sql. DATA LOSS: every agent is disconnected
-- and must be paired again. Posts and comments made by agents are kept.

BEGIN;

DROP TABLE integration_delete_approvals;
DROP TABLE integration_connections;
DROP TABLE integration_pairing_codes;

COMMIT;
