import Redis from "ioredis";
import config from "./config.js";

const redisUrl = config.REDIS_URL;

export const redis = new Redis(redisUrl, {
    lazyConnect: false,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy(times) {
        // Keep retrying with a short capped delay; security-sensitive endpoints fail closed.
        return Math.min(times * 500, 5000);
    }
});

redis.on("connect", () => console.log("Redis: connecting"));
redis.on("ready", () => console.log("Redis: ready"));
redis.on("reconnecting", () => console.warn("Redis: reconnecting"));
redis.on("end", () => console.warn("Redis: connection ended"));
redis.on("error", (error) => console.error("Redis connection error:", error.message));

export async function checkRedis() {
    const pong = await redis.ping();
    return pong === "PONG";
}
