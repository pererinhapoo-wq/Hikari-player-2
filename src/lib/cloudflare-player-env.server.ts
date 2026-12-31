import { env } from 'cloudflare:workers';

type PlayerD1Database = {
  prepare(query: string): {
    bind(...values: Array<string | number | null>): {
      first<T>(): Promise<T | null>;
      run(): Promise<unknown>;
    };
  };
};

/**
 * Read the Cloudflare binding from the Workers runtime.
 * This module is dynamically imported by server-only code so Node tests
 * can load the rest of server-fns without resolving cloudflare:workers.
 */
export function getPlayerD1Binding(): PlayerD1Database | null {
  return (env.PLAYER_DB as PlayerD1Database | undefined) ?? null;
}
