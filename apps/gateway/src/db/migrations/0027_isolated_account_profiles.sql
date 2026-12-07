ALTER TABLE account_profiles ADD COLUMN credential_source TEXT NOT NULL DEFAULT 'vault'
  CHECK (credential_source IN ('vault', 'isolated'));
