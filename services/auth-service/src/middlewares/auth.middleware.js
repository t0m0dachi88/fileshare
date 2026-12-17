
import jwt from "jsonwebtoken";
import config from "../config/config.js";
import userModel from "../models/user.model.js";
import sessionModel from "../models/session.model.js";
import { redis } from "../config/redis.js";
import { isTokenBlacklisted } from "../utils/token-security.js";

export const authenticate = async (req, res, next) => {
    const startTime = performance.now();

    try {
        // 1. Extract access token
        const [scheme, token] = (
            req.headers.authorization || ""
        ).split(" ");

        if (scheme?.toLowerCase() !== "bearer" || !token) {
            return res.status(401).json({
                message: "Bearer access token required"
            });
        }

        // 2. Verify JWT
        const decoded = jwt.verify(token, config.JWT_SECRET);

        if (!decoded.id || !decoded.sessionId) {
            return res.status(401).json({
                message: "Invalid token"
            });
        }

        // 3. Check Redis token blacklist
        const blacklistStart = performance.now();

        try {
            if (await isTokenBlacklisted(token)) {
                return res.status(401).json({
                    message: "Access token has been revoked"
                });
            }
        } catch (error) {
            console.error("Blacklist check failed:", error.message);

            return res.status(503).json({
                message: "Token security service unavailable"
            });
        }

        console.log(
            `Blacklist check: ${(performance.now() - blacklistStart).toFixed(2)} ms`
        );

        // 4. Validate active session from MongoDB
        const sessionStart = performance.now();

        const session = await sessionModel.findOne({
            _id: decoded.sessionId,
            user: decoded.id,
            revoked: false
        }).lean();

        console.log(
            `Session query: ${(performance.now() - sessionStart).toFixed(2)} ms`
        );

        if (!session) {
            return res.status(401).json({
                message: "Session expired or revoked"
            });
        }

        // 5. Retrieve user information
        const cacheKey = `user:${decoded.id}`;

        let user = null;
        let cacheStatus = "miss";

        const cacheStart = performance.now();

        // Only use cached profile data for GET ME.
        // Other routes retrieve fresh user information
        // to prevent stale role-based authorization.
        const useProfileCache =
            req.method === "GET" &&
            req.baseUrl === "/api/auth" &&
            req.path === "/get-me";

        if (useProfileCache) {
            try {
                const cachedUser = await redis.get(cacheKey);

                if (cachedUser) {
                    user = JSON.parse(cachedUser);
                    cacheStatus = "hit";

                    console.log(`[Redis HIT] ${cacheKey}`);
                } else {
                    console.log(`[Redis MISS] ${cacheKey}`);
                }
            } catch (error) {
                console.warn(
                    "Redis cache read failed:",
                    error.message
                );
            }
        }

        console.log(
            `Cache lookup: ${(performance.now() - cacheStart).toFixed(2)} ms`
        );

        // 6. Query MongoDB only when necessary
        if (!user) {
            const dbStart = performance.now();

            user = await userModel
                .findById(decoded.id)
                .select("username email role")
                .lean();

            console.log(
                `User DB query: ${(performance.now() - dbStart).toFixed(2)} ms`
            );

            if (!user) {
                return res.status(401).json({
                    message: "User not found"
                });
            }

            // Store profile information in Redis
            if (useProfileCache) {
                try {
                    await redis.set(
                        cacheKey,
                        JSON.stringify(user),
                        "EX",
                        3600
                    );

                    console.log(`[Redis SET] ${cacheKey}`);
                } catch (error) {
                    console.warn(
                        "Redis cache write failed:",
                        error.message
                    );
                }
            }
        }

        // 7. Attach authenticated information
        req.user = user;
        req.session = session;
        req.accessToken = token;
        req.cacheStatus = cacheStatus;

        console.log(
            `Authentication completed: ${(performance.now() - startTime).toFixed(2)} ms`
        );

        return next();

    } catch (error) {
        if ([
            "JsonWebTokenError",
            "TokenExpiredError",
            "NotBeforeError",
            "CastError"
        ].includes(error.name)) {
            return res.status(401).json({
                message: "Invalid or expired token"
            });
        }

        console.error("Authentication failed:", error);

        return res.status(500).json({
            message: "Authentication failed"
        });
    }
};
