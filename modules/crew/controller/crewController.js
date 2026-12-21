import { listCrews, createCrew, updateCrew, deleteCrew, crewAvailability, setCrewDays } from "../service/crewService.js";
import asyncHandler from "../../../utils/asyncHandler.js";
import { successResponse } from "../../../utils/apiResponse.js";

export const getAll = asyncHandler(async (req, res) => successResponse(res, { data: await listCrews(req.query, req.user) }));
export const create = asyncHandler(async (req, res) => successResponse(res, { data: await createCrew(req.body, req.user) }, 201));
export const update = asyncHandler(async (req, res) => successResponse(res, { data: await updateCrew(req.params.id, req.body, req.user) }));
export const remove = asyncHandler(async (req, res) => {
    await deleteCrew(req.params.id, req.user);
    successResponse(res, { message: "Crew removed" });
});
export const availability = asyncHandler(async (req, res) => successResponse(res, { data: await crewAvailability(req.query, req.user) }));
export const setDays = asyncHandler(async (req, res) => successResponse(res, { data: await setCrewDays(req.params.id, req.body, req.user) }));
