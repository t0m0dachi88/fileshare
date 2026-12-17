import { Router } from "express";
import * as authController from "../controllers/auth.controller.js";
import { authenticate } from "../middlewares/auth.middleware.js";
import { rateLimit } from "../middlewares/rate-limit.middleware.js";

const authRouter = Router();

authRouter.post("/register", rateLimit({ name: "register", windowSeconds: 60 * 60, maxRequests: 5, message: "Too many registration attempts from this IP." }), authController.register);
authRouter.post("/login", rateLimit({ name: "login", windowSeconds: 15 * 60, maxRequests: 10, message: "Too many login attempts. Try again in 15 minutes." }), authController.login);
authRouter.get("/get-me", authenticate, authController.getMe);
authRouter.post("/refresh-token", rateLimit({ name: "refresh", windowSeconds: 15 * 60, maxRequests: 30 }), authController.refreshToken);
authRouter.post("/logout", authController.logout);
authRouter.post("/logout-all", authController.logoutAll);


authRouter.post("/forgot-password", rateLimit({ name: "forgot-password", windowSeconds: 60 * 60, maxRequests: 5, message: "Too many forgot password attempts from this IP." }), authController.forgotPassword);
authRouter.post("/verify-otp", authController.verifyOtp);
authRouter.post("/reset-password", authenticate, authController.resetPassword);


export default authRouter;
