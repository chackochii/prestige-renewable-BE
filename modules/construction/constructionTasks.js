// The construction tasks a job must finish before it leaves the stage, as
// [record key, name]. The screen's list of them (the frontend's
// constants/constructionTasks.js) must name the same keys.
export const CONSTRUCTION_TASKS = [
    ["crew_availability", "Crew availability"],
    ["customer_slots", "Customer dates"],
    ["lock_crew", "Lock crew & date"],
    ["job_details", "Job details to crew"],
    ["boq_signoff", "BOQ sign-off"],
    ["tools", "Tools checklist"],
    ["swms", "SWMS sign-off"],
    ["installation", "Installation"],
    ["labelling", "Labelling"],
    ["commissioning", "Commissioning"],
    ["cleanup", "Site clean-up"],
    ["green_deal_photos", "Green Deal photos"],
    ["extra_materials", "Extra materials"],
    ["serials", "Warranty & serial numbers"],
    ["handover", "Handover to the client"],
    ["share_docs", "Share documents"],
];
