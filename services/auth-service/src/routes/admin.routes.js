import { Router } from "express";
import { authenticate } from "../middlewares/auth.middleware.js";
import { authorize } from "../middlewares/role.middleware.js";
import { getAllUsers } from "../controllers/admin.controller.js";

const adminRouter = Router();
adminRouter.use(authenticate, authorize("admin"));
adminRouter.get("/users", getAllUsers);
export default adminRouter;
