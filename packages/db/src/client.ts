import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

/**
 * Consumers of this package (the Next.js web app and the MCP server) run as
 * separate processes and should each configure their own pool size via
 * DATABASE_CONNECTION_LIMIT, since Prisma's default pool sizing assumes a
 * single consumer. See README.md "Connection pooling" for guidance on
 * PgBouncer in production.
 */
export interface PrismaClientOptions {
  /** Override DATABASE_URL, e.g. for a per-test throwaway schema. */
  databaseUrl?: string;
  /** Max number of connections this process may open. Defaults to 5. */
  connectionLimit?: number;
  log?: ("query" | "info" | "warn" | "error")[];
}

export function createPrismaClient(
  options: PrismaClientOptions = {},
): PrismaClient {
  const base = options.databaseUrl ?? process.env.DATABASE_URL;
  if (!base) throw new Error("DATABASE_URL is required");

  const url = new URL(base);
  const schema = url.searchParams.get("schema") ?? undefined;
  if (schema?.includes('"') || schema?.includes("\0")) {
    throw new Error("DATABASE_URL schema must not contain quotes or null bytes");
  }
  const limit = Number(
    url.searchParams.get("connection_limit") ??
      options.connectionLimit ??
      process.env.DATABASE_CONNECTION_LIMIT ??
      5,
  );
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("Database connection limit must be a positive integer");
  }
  url.searchParams.delete("schema");
  url.searchParams.delete("connection_limit");
  url.searchParams.delete("pgbouncer");
  if (schema) {
    const quotedSchema = `"${schema.replace(/"/g, '""')}"`.replace(
      /[\\\s]/g,
      "\\$&",
    );
    const existing = url.searchParams.get("options");
    url.searchParams.set(
      "options",
      `${existing ? `${existing} ` : ""}-c search_path=${quotedSchema}`,
    );
  }
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: url.toString(), max: limit }, { schema }),
    log: options.log,
  });
}

let sharedClient: PrismaClient | undefined;

/**
 * Lazily-created, process-wide singleton. Both the web app and the MCP
 * server should call this once at startup rather than instantiating
 * PrismaClient directly, so that the connection pool is sized once per
 * process (see DATABASE_CONNECTION_LIMIT).
 */
export function getPrismaClient(): PrismaClient {
  if (!sharedClient) {
    sharedClient = createPrismaClient();
  }
  return sharedClient;
}

export async function disconnectPrismaClient(): Promise<void> {
  if (sharedClient) {
    await sharedClient.$disconnect();
    sharedClient = undefined;
  }
}
