import { redis } from "../config/redis.js";

/** Redis-backed fixed-window limiter shared by all app instances using this Redis DB. */
export function rateLimit({ name, windowSeconds, maxRequests, message = "Too many requests. Please try again later." }) {
    return async (req, res, next) => {
        try {
            const ip = (req.ip || req.socket?.remoteAddress || "unknown").replace(/[^a-zA-Z0-9:._-]/g, "_");
            const key = `auth:rate-limit:${name}:${ip}`;
            const [count, ttl] = await redis.eval(
                `local current = redis.call('INCR', KEYS[1])
                 if current == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
                 local remaining = redis.call('TTL', KEYS[1])
                 return { current, remaining }`,
                1,
                key,
                windowSeconds
            );
            res.setHeader("RateLimit-Limit", String(maxRequests));
            res.setHeader("RateLimit-Remaining", String(Math.max(0, maxRequests - count)));
            res.setHeader("RateLimit-Reset", String(Math.max(0, ttl)));

            if (count > maxRequests) {
                res.setHeader("Retry-After", String(Math.max(1, ttl)));
                return res.status(429).json({
                    message,
                    retryAfterSeconds: Math.max(1, ttl)
                });
            }
            return next();
        } catch (error) {
            console.error(`Rate limiter (${name}) failed:`, error.message);
            // Fail closed: do not silently disable abuse protection when Redis is unavailable.
            return res.status(503).json({
                message: "Rate limiting service is temporarily unavailable. Please try again shortly."
            });
        }
    };
}
