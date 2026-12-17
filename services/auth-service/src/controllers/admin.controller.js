import userModel from "../models/user.model.js";
import { redis } from "../config/redis.js";

export async function getAllUsers(req, res) {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));

        const [users, totalUsers] = await Promise.all([
            userModel.find()
                .select("username email role createdAt")
                .sort({ _id: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),

            userModel.countDocuments()
        ]);

        return res.status(200).json({
            message: "Users fetched successfully",
            totalUsers,
            page,
            limit,
            totalPages: Math.ceil(totalUsers / limit),
            users
        });

    } catch (error) {
        return res.status(500).json({
            message: "Failed to fetch users"
        });
    }
}
