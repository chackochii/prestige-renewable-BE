import { Router } from "express";
import * as crews from "../modules/crew/controller/crewController.js";
import tokenValidator from "../middleware/tokenValidator.js";
import requirePermission, { requireAnyPermission } from "../middleware/requirePermission.js";
import { requireUnitAccess } from "../middleware/requireUnitAccess.js";

const router = Router();

router.use(tokenValidator);

// A business unit's crews (Control Centre → Crews). Anyone who can read
// construction or the Control Centre lists them (the crew calendar and the
// construction tasks offer them); adding, changing and removing is admin.update.
const see = requireAnyPermission("construction.read", "admin.read");
const manage = requirePermission("admin.update");
// The crew calendar (free all day / morning / afternoon, on leave, not available) is kept by whoever runs construction, or an administrator.
const planDays = requireAnyPermission("construction.update", "admin.update");
const unitInQuery = requireUnitAccess((req) => req.query.businessUnitId);
const unitInBody = requireUnitAccess((req) => req.body?.businessUnitId);

router.get("/", see, unitInQuery, crews.getAll); // ?businessUnitId= &type=internal|external &includeInactive=1
router.post("/", manage, unitInBody, crews.create); // { businessUnitId, name, type: internal|external, members?, leadName?, email?, whatsapp?, notes?, active? }
router.get("/availability", see, unitInQuery, crews.availability); // ?businessUnitId= &from=&to= (YYYY-MM-DD) → { from, to, days: { [crewId]: { "YYYY-MM-DD": state } } }
router.put("/:id/days", planDays, crews.setDays); // { days: { "YYYY-MM-DD": "full" | "first" | "second" | "leave" | "unavailable" | "none" } } - full / first / second mean the crew is FREE; none takes the mark off
router.patch("/:id", manage, crews.update); // any of the above (not the unit)
router.delete("/:id", manage, crews.remove);

export default router;
