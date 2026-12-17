import app from "./src/app.js";
import connectDB from "./src/config/database.js";
import { checkRedis, redis } from "./src/config/redis.js";
import config from "./src/config/config.js";

async function startServer() {
    try {
        await connectDB();
        try {
            await checkRedis();
            console.log("Connected to Redis");
        } catch (error) {
            console.error("Redis is not ready. Health check will report degraded status; rate-limited and token-security routes will fail closed.", error.message);
        }

        const server = app.listen(config.PORT, () => {
            console.log(`Server is running on port ${config.PORT}`);
        });

        const shutdown = async (signal) => {
            console.log(`${signal} received. Shutting down...`);
            server.close(async () => {
                await redis.quit().catch(() => redis.disconnect());
                process.exit(0);
            });
        };
        process.on("SIGINT", () => shutdown("SIGINT"));
        process.on("SIGTERM", () => shutdown("SIGTERM"));
    } catch (error) {
        console.error("Server startup failed:", error);
        process.exit(1);
    }
}

startServer();
