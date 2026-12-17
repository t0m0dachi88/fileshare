import express from "express";
import morgan from "morgan";
import cookieParser from "cookie-parser";
import cors from "cors";
import path from "node:path";
import mongoose from "mongoose";
import authRouter from "./routes/auth.routes.js";
import adminRouter from "./routes/admin.routes.js";
import { checkRedis } from "./config/redis.js";

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "20kb" }));
app.use(morgan("dev"));
app.use(cookieParser());
app.use(cors({
    origin: process.env.CORS_ORIGIN || "http://localhost:3000",
    credentials: true
}));

app.get("/api/health", async (req, res) => {
    let redisStatus = "down";
    try {
        await checkRedis();
        redisStatus = "up";
    } catch {
        // Health endpoint reports dependency state without exposing connection details.
    }
    const mongoStatus = mongoose.connection.readyState === 1 ? "up" : "down";
    const healthy = redisStatus === "up" && mongoStatus === "up";
    return res.status(healthy ? 200 : 503).json({
        status: healthy ? "ok" : "degraded",
        services: { mongodb: mongoStatus, redis: redisStatus }
    });
});

app.use("/api/auth", authRouter);
app.use("/api/admin", adminRouter);

app.get("/test", (req, res) => res.sendFile(path.resolve("index.html")));

app.use((req, res) => res.status(404).json({ message: "Route not found" }));
app.use((error, req, res, next) => {
    console.error("Unhandled request error:", error);
    if (res.headersSent) return next(error);
    return res.status(error.status || 500).json({
        message: error.status && error.status < 500 ? error.message : "Internal server error"
    });
});

export default app;
