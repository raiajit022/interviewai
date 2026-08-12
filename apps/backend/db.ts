/**
 * The single Prisma client for the whole backend.
 *
 * A PrismaClient owns a pool of database connections, so the app must create
 * exactly one and share it. Creating a client per request would open a new pool
 * each time and quickly exhaust Postgres's connection limit — which is why every
 * other file imports `prisma` from here instead of constructing its own.
 *
 * `PrismaPg` is a driver adapter: it tells Prisma to run queries through the
 * `pg` Node driver rather than Prisma's own native engine.
 */
import { PrismaClient } from "./generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

const adapter = new PrismaPg({
    connectionString: process.env.DATABASE_URL!,
});

export const prisma = new PrismaClient({ adapter });
