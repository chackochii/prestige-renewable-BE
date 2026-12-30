// The construction photos: how many each task takes, and what the Green Deal
// photo check does with them. Pure, so the rules can be tested on their own.
//
//   Installation, labelling, commissioning, site clean-up: at least 10 photos,
//   up to 20. Extra materials: at least 1, up to 20.
//
//   The Green Deal photo check needs at least 10 approved photos in each of the
//   four tasks. Marking it complete takes the ones not approved off the job (the
//   screen sends the four tasks without them, in the same save as the check),
//   and from then until the check is reopened those four tasks' photos stay as
//   they are: none added, removed or un-approved.
//
//   A photo that leaves the record (removed by the office, or not approved when
//   the check was completed) has its document and its stored file deleted.

export const MIN_PHOTOS_PER_TASK = 10;
export const MAX_PHOTOS_PER_TASK = 20;
export const GREEN_DEAL_PHOTO_TASKS = [
    ["installation", "Installation"],
    ["labelling", "Labelling"],
    ["commissioning", "Commissioning"],
    ["cleanup", "Site clean-up"],
];
const GREEN_DEAL_KEYS = GREEN_DEAL_PHOTO_TASKS.map(([key]) => key);
// Every task that holds photos.
export const PHOTO_TASK_KEYS = [...GREEN_DEAL_KEYS, "extra_materials"];
const LABEL = Object.fromEntries([...GREEN_DEAL_PHOTO_TASKS, ["extra_materials", "Extra materials"]]);

const photosOf = (task) => (Array.isArray(task?.photos) ? task.photos : []);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Whether the Green Deal check is complete, so the four tasks' photos are fixed. */
export const greenDealLocked = (tasks = {}) => Boolean(tasks.green_deal_photos?.done);

/** Whether a task's photos are fixed by the Green Deal check. */
export const photosLockedFor = (tasks, taskKey) => GREEN_DEAL_KEYS.includes(taskKey) && greenDealLocked(tasks);

/** The ids of every photo on the record's photo tasks. */
export const photoIdsOf = (tasks = {}) => new Set(PHOTO_TASK_KEYS.flatMap((k) => photosOf(tasks[k]).map((p) => Number(p?.id)).filter((id) => Number.isInteger(id) && id > 0)));

const sameList = (a, b) => JSON.stringify(a.map((p) => [Number(p?.id), Boolean(p?.valid)])) === JSON.stringify(b.map((p) => [Number(p?.id), Boolean(p?.valid)]));

/**
 * A save of the construction tasks, checked against the photo rules.
 * before / after: record.tasks as they were and as they would be saved; sent: the task keys the save changes.
 * → { status, message } when it breaks a rule, or { removedIds } (the photos that leave the record, whose files are to go).
 */
export function checkPhotoSave(before = {}, after = {}, sent = []) {
    for (const key of sent) {
        if (!PHOTO_TASK_KEYS.includes(key)) continue;
        const photos = after[key]?.photos;
        if (photos !== undefined && !Array.isArray(photos)) return { status: 400, message: `${LABEL[key]}: photos must be a list` };
        if (photosOf(after[key]).length > MAX_PHOTOS_PER_TASK) return { status: 400, message: `${LABEL[key]} can hold up to ${MAX_PHOTOS_PER_TASK} photos.` };
    }
    const wasLocked = greenDealLocked(before);
    if (greenDealLocked(after)) {
        if (!wasLocked) {
            // Completing the check: every photo left on the four tasks is approved, and there are enough of them.
            for (const [key, label] of GREEN_DEAL_PHOTO_TASKS) {
                const photos = photosOf(after[key]);
                const approved = photos.filter((p) => p?.valid === true).length;
                if (approved < photos.length) return { status: 409, message: `${label} still has ${plural(photos.length - approved, "photo")} not approved. Approve them or let them be deleted, then complete the Green Deal check.` };
                if (approved < MIN_PHOTOS_PER_TASK) return { status: 409, message: `${label} needs at least ${MIN_PHOTOS_PER_TASK} approved photos before the Green Deal check can be completed.` };
            }
        } else {
            for (const key of sent) {
                if (!GREEN_DEAL_KEYS.includes(key)) continue;
                if (!sameList(photosOf(before[key]), photosOf(after[key])))
                    return { status: 409, message: `The Green Deal photo check is complete, so the ${LABEL[key].toLowerCase()} photos can't be changed. Reopen the check first.` };
            }
        }
    }
    const kept = photoIdsOf(after);
    return { removedIds: [...photoIdsOf(before)].filter((id) => !kept.has(id)) };
}

/** What a crew upload or removal on a section is refused with while the check holds its photos, or "". */
export const lockedMessage = (tasks, taskKey) =>
    photosLockedFor(tasks, taskKey) ? `The office has finished checking the ${LABEL[taskKey].toLowerCase()} photos for Green Deal, so they can't be changed now. Ask the office if a photo needs to change.` : "";
