CREATE TABLE IF NOT EXISTS replay_genesis_accounts (
  address TEXT PRIMARY KEY NOT NULL,
  balance TEXT NOT NULL DEFAULT '0',
  nonce TEXT NOT NULL DEFAULT '0',
  code TEXT NOT NULL DEFAULT '0x'
);

CREATE TABLE IF NOT EXISTS replay_genesis_storage (
  address TEXT NOT NULL,
  slot TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (address, slot)
);
