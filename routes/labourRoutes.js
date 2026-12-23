// Labour & Service: the priced list of labour and other services the quote offers
// (modules/labour). Guarded by labour.*; ADM bypasses in code. Items are shared
// by every business unit, like the other products.
import { Router } from "express";
import * as labour from "../modules/labour/controller/labourController.js";
import tokenValidator from "../middleware/tokenValidator.js";
import requirePermission from "../middleware/requirePermission.js";

const router = Router();

router.use(tokenValidator);

router.get("/categories", requirePermission("labour.read"), labour.listCategories); // ?includeInactive=1
router.get("/items", requirePermission("labour.read"), labour.listItems); // ?search= &categoryId= &includeInactive=1 &page= &pageSize=
router.post("/items", requirePermission("labour.create"), labour.createItem); // { name, categoryId, salesPrice, unit?, brand?, description?, sku? }
router.patch("/items/:id", requirePermission("labour.update"), labour.updateItem); // any of those, and isActive
router.delete("/items/:id", requirePermission("labour.delete"), labour.removeItem); // takes the item off the list

export default router;
