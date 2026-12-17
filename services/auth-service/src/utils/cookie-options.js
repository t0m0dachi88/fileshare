import config from "../config/config.js";

export const refreshCookieOptions = {
    httpOnly: true,
    secure: config.COOKIE_SECURE,
    sameSite: config.COOKIE_SAME_SITE,
    path: "/api/auth",
    maxAge: 7 * 24 * 60 * 60 * 1000
};

export const refreshCookieClearOptions = {
    httpOnly: true,
    secure: config.COOKIE_SECURE,
    sameSite: config.COOKIE_SAME_SITE,
    path: "/api/auth"
};
