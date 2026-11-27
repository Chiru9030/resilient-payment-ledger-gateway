/**
 * Pure runtime database URL resolver shared across application entrypoint and tests.
 */
export function resolveDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL?.trim()) {
    return process.env.DATABASE_URL.trim();
  }
  const pgHost = process.env.POSTGRES_HOST?.trim();
  const pgUser = process.env.POSTGRES_USER?.trim();
  const pgPass = process.env.POSTGRES_PASSWORD?.trim();
  const pgDb = process.env.POSTGRES_DB?.trim();
  if (pgHost && pgUser && pgPass && pgDb) {
    const pgPort = process.env.POSTGRES_PORT?.trim() || '5432';
    return `postgresql://${encodeURIComponent(pgUser)}:${encodeURIComponent(pgPass)}@${pgHost}:${pgPort}/${encodeURIComponent(pgDb)}`;
  }
  return undefined;
}
