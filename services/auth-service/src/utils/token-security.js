import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { redis } from "../config/redis.js";

const BLACKLIST_PREFIX = "auth:blacklist:";

export function hashToken(token) {
    return crypto.createHash("sha256").update(token).digest("hex");
}

function remainingTokenTtl(token) {
    const decoded = jwt.decode(token);
    if (!decoded || typeof decoded.exp !== "number") return 60;
    return Math.max(1, decoded.exp - Math.floor(Date.now() / 1000));
}

export async function blacklistToken(token) {
    if (!token) return;
    const ttl = remainingTokenTtl(token);
    await redis.set(`${BLACKLIST_PREFIX}${hashToken(token)}`, "1", "EX", ttl);
}

export async function isTokenBlacklisted(token) {
    if (!token) return false;
    return (await redis.exists(`${BLACKLIST_PREFIX}${hashToken(token)}`)) === 1;
}
