import userModel from "../models/user.model.js";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import config from "../config/config.js";
import sessionModel from "../models/session.model.js";
import { redis } from "../config/redis.js";
import { blacklistToken, hashToken, isTokenBlacklisted } from "../utils/token-security.js";
import { refreshCookieOptions, refreshCookieClearOptions } from "../utils/cookie-options.js";
import { sendEmail } from "../services/email.service.js";

const ACCESS_TOKEN_TTL = "15m";
const REFRESH_TOKEN_TTL = "7d";
const passwordDigest = (password) => crypto.createHash("sha256").update(password).digest("hex");
const createRefreshToken = (userId) => jwt.sign({ id: userId }, config.JWT_SECRET, { expiresIn: REFRESH_TOKEN_TTL });
const createAccessToken = (userId, sessionId) => jwt.sign({ id: userId, sessionId }, config.JWT_SECRET, { expiresIn: ACCESS_TOKEN_TTL });
const readBearerToken = (req) => {
    const [scheme, token] = (req.headers.authorization || "").split(" ");
    return scheme?.toLowerCase() === "bearer" ? token : null;
};
const sendJwtError = (res, error) => {
    if (["JsonWebTokenError", "TokenExpiredError", "NotBeforeError"].includes(error?.name)) {
        return res.status(401).json({ message: "Invalid or expired token" });
    }
    throw error;
};

export async function register(req, res) {
    const username = String(req.body.username || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = req.body.password;

    if (!username || !email || !password) {
        return res.status(400).json({ message: "Username, email and password are required" });
    }
    if (typeof password !== "string" || password.length < 8) {
        return res.status(400).json({ message: "Password must be at least 8 characters long" });
    }

    const isAlreadyRegistered = await userModel.findOne({ $or: [{ username }, { email }] });
    if (isAlreadyRegistered) {
        return res.status(409).json({ message: "Username or email already exists" });
    }

    const user = await userModel.create({ username, email, password: passwordDigest(password) });
    const refreshToken = createRefreshToken(user._id);
    const session = await sessionModel.create({
        user: user._id,
        refreshTokenHash: hashToken(refreshToken),
        ip: req.ip,
        userAgent: req.headers["user-agent"] || "unknown"
    });
    const accessToken = createAccessToken(user._id, session._id);

    res.cookie("refreshToken", refreshToken, refreshCookieOptions);
    return res.status(201).json({
        message: "User registered successfully",
        user: { id: user._id, username: user.username, email: user.email, role: user.role },
        accessToken
    });
}

export async function login(req, res) {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = req.body.password;
    if (!email || typeof password !== "string") {
        return res.status(400).json({ message: "Email and password are required" });
    }

    const user = await userModel.findOne({ email });
    if (!user || passwordDigest(password) !== user.password) {
        return res.status(401).json({ message: "Invalid email or password" });
    }

    const refreshToken = createRefreshToken(user._id);
    const session = await sessionModel.create({
        user: user._id,
        refreshTokenHash: hashToken(refreshToken),
        ip: req.ip,
        userAgent: req.headers["user-agent"] || "unknown"
    });
    const accessToken = createAccessToken(user._id, session._id);

    res.cookie("refreshToken", refreshToken, refreshCookieOptions);
    return res.status(200).json({
        message: "Logged in successfully",
        user: { id: user._id, username: user.username, email: user.email, role: user.role },
        accessToken
    });
}


export async function getMe(req, res) {
    return res.status(200).json({
        message: "User fetched successfully",
        user: req.user,
        cache: req.cacheStatus
    });
}


export async function refreshToken(req, res) {
    const oldRefreshToken = req.cookies.refreshToken;
    if (!oldRefreshToken) return res.status(401).json({ message: "Refresh token not found" });

    try {
        const decoded = jwt.verify(oldRefreshToken, config.JWT_SECRET);
        if (await isTokenBlacklisted(oldRefreshToken)) {
            return res.status(401).json({ message: "Refresh token has been revoked" });
        }

        const oldHash = hashToken(oldRefreshToken);
        const newRefreshToken = createRefreshToken(decoded.id);
        const newHash = hashToken(newRefreshToken);
        const session = await sessionModel.findOneAndUpdate(
            { user: decoded.id, refreshTokenHash: oldHash, revoked: false },
            { $set: { refreshTokenHash: newHash } },
            { new: true }
        );
        if (!session) return res.status(401).json({ message: "Invalid refresh token or session" });

        // The old refresh token is already unusable because its stored hash was rotated.
        // Redis blacklist is an additional defense; rotation remains safe if Redis briefly drops.
        try { await blacklistToken(oldRefreshToken); }
        catch (error) { console.warn("Could not add rotated refresh token to Redis blacklist:", error.message); }
        const accessToken = createAccessToken(decoded.id, session._id);
        res.cookie("refreshToken", newRefreshToken, refreshCookieOptions);
        return res.status(200).json({ message: "Access token refreshed successfully", accessToken });
    } catch (error) {
        return sendJwtError(res, error);
    }
}

export async function logout(req, res) {
    const refreshToken = req.cookies.refreshToken;
    if (!refreshToken) return res.status(400).json({ message: "Refresh token not found" });

    try {
        const decoded = jwt.verify(refreshToken, config.JWT_SECRET);
        const session = await sessionModel.findOne({ user: decoded.id, refreshTokenHash: hashToken(refreshToken), revoked: false });
        if (!session) {
            res.clearCookie("refreshToken", refreshCookieClearOptions);
            return res.status(400).json({ message: "Invalid refresh token or session" });
        }

        session.revoked = true;
        await session.save();
        try {
            await blacklistToken(refreshToken);
            const accessToken = readBearerToken(req);
            if (accessToken) await blacklistToken(accessToken);
        } catch (error) {
            // MongoDB session revocation already invalidates every token for this session.
            console.warn("Redis blacklist unavailable during logout; MongoDB session was revoked:", error.message);
        }
        res.clearCookie("refreshToken", refreshCookieClearOptions);
        return res.status(200).json({ message: "Logged out successfully" });
    } catch (error) {
        return sendJwtError(res, error);
    }
}

export async function logoutAll(req, res) {
    const refreshToken = req.cookies.refreshToken;
    if (!refreshToken) return res.status(401).json({ message: "Refresh token not found" });

    try {
        const decoded = jwt.verify(refreshToken, config.JWT_SECRET);
        const currentSession = await sessionModel.findOne({ user: decoded.id, refreshTokenHash: hashToken(refreshToken), revoked: false });
        if (!currentSession) {
            res.clearCookie("refreshToken", refreshCookieClearOptions);
            return res.status(401).json({ message: "Invalid refresh token or session" });
        }

        const result = await sessionModel.updateMany({ user: decoded.id, revoked: false }, { $set: { revoked: true } });
        try {
            await blacklistToken(refreshToken);
            const accessToken = readBearerToken(req);
            if (accessToken) await blacklistToken(accessToken);
        } catch (error) {
            // All MongoDB sessions were revoked, so existing access tokens fail session validation.
            console.warn("Redis blacklist unavailable during logout-all; MongoDB sessions were revoked:", error.message);
        }
        res.clearCookie("refreshToken", refreshCookieClearOptions);
        return res.status(200).json({ message: "Logged out from all devices successfully", sessionsRevoked: result.modifiedCount });
    } catch (error) {
        return sendJwtError(res, error);
    }
}


export async function forgotPassword(req, res) {
    const email = String(req.body.email || "").trim().toLowerCase();
    if (!email) {
        return res.status(400).json({ message: "Email is required" });
    }

    const user = await userModel.findOne({ email });
    if (!user) {
        return res.status(404).json({ message: "User with this email does not exist" });
    }
 const otp = Math.floor(100000 + Math.random() * 900000).toString(); // Generate a 6-digit OTP
 try {
    const info = await sendEmail({
      to: email,
      subject: "Password Reset OTP",
      text: `Your OTP for password reset is: ${otp}`,
      html: `<h1>Password Reset</h1><p>Your OTP for password reset is: <strong>${otp}</strong></p>`,
    });

    console.log("Email sent:", info.messageId);
  } catch (error) {
    console.error("Email failed:", error.message);
  }
  const hashedOtp = crypto
  .createHash("sha256")
  .update(otp)
  .digest("hex");
try{
await redis.set(
  `password-reset:${req.body.email}`,
  hashedOtp,
  "EX",
  130
);
}catch(error){
 console.error("Redis error:", error.message);
}


}

export async function verifyOtp(req, res) {
    const storedOtp = await redis.get(
  `password-reset:${req.body.email}`
);

if (!storedOtp) {
  return res.status(400).json({
    message: "OTP expired or invalid",
  });
}

const hashedOtp = crypto
  .createHash("sha256")
  .update(req.body.otp)
  .digest("hex");

if (hashedOtp !== storedOtp) {
  return res.status(400).json({
    message: "Invalid OTP",
  });
}

// OTP successfully verified
await redis.del(`password-reset:${req.body.email}`);

// Generate reset authorization token
 const user = await userModel.findOne({ email: req.body.email });
if (!user) {
  return res.status(404).json({
    message: "User with this email does not exist",
  });
}
  const refreshToken = createRefreshToken(user._id);
    const session = await sessionModel.create({
        user: user._id,
        refreshTokenHash: hashToken(refreshToken),
        ip: req.ip,
        userAgent: req.headers["user-agent"] || "unknown"
    });
    const accessToken = createAccessToken(user._id, session._id);

    res.cookie("refreshToken", refreshToken, refreshCookieOptions);
    return res.status(200).json({
        message: "Logged in successfully",
        user: { id: user._id, username: user.username, email: user.email, role: user.role },
        accessToken
    });
}


export async function resetPassword(req, res) {
    const token = req.headers.authorization?.split(" ")[1];
    if (!token) {
        return res.status(401).json({ message: "Authorization token required" });
    }
    try{
        const decoded = jwt.verify(token, config.JWT_SECRET);
        const user = await userModel.findById(decoded.id);
        if (!user) {
            return res.status(404).json({ message: "User not found" });
        }
        const oldPassword = req.body.oldPassword;
        if (!oldPassword || passwordDigest(oldPassword) !== user.password) {
            return res.status(401).json({ message: "Old password is incorrect" });
        }
        const newPassword = req.body.newPassword;
        if (!newPassword || typeof newPassword !== "string" || newPassword.length < 8) {
            return res.status(400).json({ message: "New password must be at least 8 characters long" });
        }
        user.password=crypto.createHash("sha256").update(newPassword).digest("hex");
        await user.save();
        return res.status(200).json({ message: "Password reset successfully" });    
    
    }catch(error){
        return sendJwtError(res, error);
    }
}