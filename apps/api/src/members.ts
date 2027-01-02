import { createHash, randomBytes, randomUUID } from "node:crypto";
import { stringEnv } from "./env.js";

export const memberRoles = ["editor", "reviewer"] as const;
/** Editors write, submit and queue posts; reviewers approve or reject them. */
export type MemberRole = (typeof memberRoles)[number];
export type Member = { id: string; name: string; role: MemberRole; createdAt: string };

export interface MemberRepository {
  /** Shared identity for repositories synchronized by the same database. */
  readonly policyLock?: object;
  /** Oldest first. */
  list(): Promise<Member[]>;
  get(id: string): Promise<Member | undefined>;
  findByToken(token: string): Promise<Member | undefined>;
  /** Returns the member with their access token, which is not stored and can't be shown again; undefined when the name is taken. */
  add(input: { name: string; role: MemberRole }): Promise<{ member: Member; token: string } | undefined>;
  /** Removing a member ends their sessions and access at once. */
  remove(id: string): Promise<Member | undefined>;
}

// Tokens carry 256 random bits, so a plain digest can't be brute-forced and allows an indexed lookup.
const hashToken = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");
const createToken = () => `member_${randomBytes(32).toString("base64url")}`;

export function createMemoryMemberRepository(): MemberRepository {
  const members = new Map<string, { member: Member; tokenHash: string }>();
  return {
    async list() {
      return [...members.values()].map(({ member }) => member);
    },
    async get(id) {
      return members.get(id)?.member;
    },
    async findByToken(token) {
      const tokenHash = hashToken(token);
      return [...members.values()].find((entry) => entry.tokenHash === tokenHash)?.member;
    },
    async add({ name, role }) {
      if ([...members.values()].some(({ member }) => member.name === name)) return undefined;
      const token = createToken();
      const member: Member = { id: randomUUID(), name, role, createdAt: new Date().toISOString() };
      members.set(member.id, { member, tokenHash: hashToken(token) });
      return { member, token };
    },
    async remove(id) {
      const entry = members.get(id);
      members.delete(id);
      return entry?.member;
    },
  };
}

type PrismaModule = typeof import("@social/db");
type PrismaClient = ReturnType<PrismaModule["getPrismaClient"]>;

export async function createPrismaMemberRepository(options: { prisma?: PrismaClient } = {}): Promise<MemberRepository> {
  const { getPrismaClient }: PrismaModule = await import("@social/db");
  const prisma = options.prisma ?? getPrismaClient();
  type Row = Awaited<ReturnType<PrismaClient["member"]["findFirstOrThrow"]>>;
  const toMember = (row: Row): Member => ({
    id: row.id,
    name: row.name,
    role: row.role.toLowerCase() as MemberRole,
    createdAt: row.createdAt.toISOString(),
  });
  const hasCode = (error: unknown, code: string) => typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
  return {
    policyLock: prisma,
    async list() {
      return (await prisma.member.findMany({ orderBy: { createdAt: "asc" } })).map(toMember);
    },
    async get(id) {
      const row = await prisma.member.findUnique({ where: { id } });
      return row ? toMember(row) : undefined;
    },
    async findByToken(token) {
      const row = await prisma.member.findUnique({ where: { tokenHash: hashToken(token) } });
      return row ? toMember(row) : undefined;
    },
    async add({ name, role }) {
      const token = createToken();
      try {
        const row = await prisma.member.create({ data: { name, role: role === "editor" ? "EDITOR" : "REVIEWER", tokenHash: hashToken(token) } });
        return { member: toMember(row), token };
      } catch (error) {
        if (hasCode(error, "P2002")) return undefined;
        throw error;
      }
    },
    async remove(id) {
      try {
        return toMember(await prisma.member.delete({ where: { id } }));
      } catch (error) {
        if (hasCode(error, "P2025")) return undefined;
        throw error;
      }
    },
  };
}

export async function createMemberRepository(): Promise<MemberRepository> {
  return stringEnv(process.env, "DATABASE_URL") ? createPrismaMemberRepository() : createMemoryMemberRepository();
}
