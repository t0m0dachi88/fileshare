import dotenv from "dotenv";
dotenv.config();

if (!process.env.MONGO_URI) throw new Error("MONGO_URI is not defined in environment variables");
if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET is not defined in environment variables");
if (process.env.JWT_SECRET.length < 32) throw new Error("JWT_SECRET must be at least 32 characters long");

const config = {
    MONGO_URI: process.env.MONGO_URI,
    JWT_SECRET: process.env.JWT_SECRET,
    REDIS_URL: process.env.REDIS_URL || "redis://127.0.0.1:6379",
    PORT: Number(process.env.PORT || 3000),
    NODE_ENV: process.env.NODE_ENV || "development",
    CORS_ORIGIN: process.env.CORS_ORIGIN || "http://localhost:3000",
    COOKIE_SECURE: process.env.COOKIE_SECURE === "true" || process.env.NODE_ENV === "production",
    COOKIE_SAME_SITE: process.env.COOKIE_SAME_SITE || "strict"
};

export default config;
