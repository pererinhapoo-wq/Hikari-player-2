declare module 'cloudflare:workers' {
  interface PlayerD1Statement {
    bind(...values: Array<string | number | null>): {
      first<T>(): Promise<T | null>;
      run(): Promise<unknown>;
    };
  }

  interface PlayerD1Database {
    prepare(query: string): PlayerD1Statement;
  }

  export const env: {
    PLAYER_DB?: PlayerD1Database;
  };
}

export {};
