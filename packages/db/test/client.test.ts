import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { createPrismaClient } from "../src/client.js";
import { testDatabaseUrl } from "./setup.js";

describe("createPrismaClient", () => {
  it("uses the requested schema for generated and raw queries", async () => {
    const url = new URL(testDatabaseUrl());
    const schema = `${url.searchParams.get("schema")} space\\name`;
    const quotedSchema = `"${schema.replace(/"/g, '""')}"`;
    url.searchParams.delete("schema");
    const admin = new Client({ connectionString: url.toString() });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${quotedSchema}`);
    await admin.query(`CREATE TABLE ${quotedSchema}.posts (id text PRIMARY KEY)`);

    url.searchParams.set("schema", schema);
    url.searchParams.set("connection_limit", "1");
    const prisma = createPrismaClient({
      databaseUrl: url.toString(),
      connectionLimit: 2,
    });
    try {
      expect(await prisma.post.count()).toBe(0);
      expect(await prisma.$queryRaw`SELECT current_schema() AS schema`).toEqual([
        { schema },
      ]);
      const pids = await Promise.all(
        [1, 2].map(() =>
          prisma.$transaction(async (tx) => {
            const rows = await tx.$queryRaw<{ pid: number }[]>`
              SELECT pg_backend_pid() AS pid FROM pg_sleep(0.1)
            `;
            return rows[0]!.pid;
          }),
        ),
      );
      expect(pids[0]).toBe(pids[1]);
    } finally {
      await prisma.$disconnect();
      await admin.query(`DROP SCHEMA ${quotedSchema} CASCADE`);
      await admin.end();
    }
  });

  it("rejects schema names that cannot safely be used in generated SQL", () => {
    const url = new URL(testDatabaseUrl());
    url.searchParams.set("schema", 'invalid"schema');
    expect(() => createPrismaClient({ databaseUrl: url.toString() })).toThrow(
      "DATABASE_URL schema must not contain quotes or null bytes",
    );
  });

  it("rejects invalid pool limits", () => {
    expect(() =>
      createPrismaClient({ databaseUrl: testDatabaseUrl(), connectionLimit: 0 }),
    ).toThrow("Database connection limit must be a positive integer");
  });
});
