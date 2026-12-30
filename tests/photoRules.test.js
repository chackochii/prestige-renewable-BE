import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_PHOTOS_PER_TASK, MIN_PHOTOS_PER_TASK, checkPhotoSave, lockedMessage, photoIdsOf, photosLockedFor } from "../modules/construction/photoRules.js";

// n photos with ids from `from`, approved or not.
const photos = (n, from, valid = true) => Array.from({ length: n }, (_, i) => ({ id: from + i, name: `p${from + i}.jpg`, size: 100, valid }));
const fourTasks = (make) => Object.fromEntries(["installation", "labelling", "commissioning", "cleanup"].map((k, i) => [k, { photos: make(i * 100 + 1) }]));

test("the limits are 10 to 20", () => {
    assert.equal(MIN_PHOTOS_PER_TASK, 10);
    assert.equal(MAX_PHOTOS_PER_TASK, 20);
});

test("a task takes up to 20 photos, extra materials too", () => {
    assert.deepEqual(checkPhotoSave({}, { installation: { photos: photos(20, 1, false) } }, ["installation"]), { removedIds: [] });
    assert.equal(checkPhotoSave({}, { installation: { photos: photos(21, 1, false) } }, ["installation"]).status, 400);
    assert.equal(checkPhotoSave({}, { extra_materials: { photos: photos(21, 1) } }, ["extra_materials"]).status, 400);
    assert.equal(checkPhotoSave({}, { installation: { photos: "x" } }, ["installation"]).status, 400);
    // A task the save does not touch is not judged by it.
    assert.deepEqual(checkPhotoSave({}, { installation: { photos: photos(21, 1) } }, ["labelling"]), { removedIds: [] });
});

test("a photo taken off the record is listed for deleting", () => {
    const before = { installation: { photos: photos(3, 1, false) }, extra_materials: { photos: photos(2, 50) } };
    const after = { installation: { photos: photos(2, 1, false) }, extra_materials: { photos: photos(1, 50) } };
    assert.deepEqual(checkPhotoSave(before, after, ["installation", "extra_materials"]).removedIds.sort(), [3, 51]);
    // Moved from one task to another: still on the record, so kept.
    const moved = { installation: { photos: [] }, labelling: { photos: photos(3, 1, false) } };
    assert.deepEqual(checkPhotoSave({ installation: { photos: photos(3, 1, false) } }, moved, ["installation", "labelling"]).removedIds, []);
});

test("completing the Green Deal check needs 10 approved in each task and nothing unapproved left", () => {
    const before = fourTasks((from) => [...photos(12, from), ...photos(3, from + 50, false)]);
    // The screen sends the four tasks without the unapproved ones, with the check done.
    const after = { ...fourTasks((from) => photos(12, from)), green_deal_photos: { done: true, uploaded: true } };
    const result = checkPhotoSave(before, after, ["green_deal_photos", "installation", "labelling", "commissioning", "cleanup"]);
    assert.equal(result.message, undefined);
    assert.equal(result.removedIds.length, 12); // 3 from each of the four
    assert.ok(result.removedIds.includes(51) && result.removedIds.includes(353));

    // Unapproved still there.
    const withUnapproved = { ...before, green_deal_photos: { done: true } };
    const refused = checkPhotoSave(before, withUnapproved, ["green_deal_photos"]);
    assert.equal(refused.status, 409);
    assert.match(refused.message, /Installation still has 3 photos not approved/);

    // Fewer than 10 approved.
    const short = { ...fourTasks((from) => photos(12, from)), labelling: { photos: photos(9, 101) }, green_deal_photos: { done: true } };
    const tooFew = checkPhotoSave(before, short, ["green_deal_photos", "labelling"]);
    assert.equal(tooFew.status, 409);
    assert.match(tooFew.message, /Labelling needs at least 10 approved photos/);
});

test("while the check is complete the four tasks' photos stay as they are", () => {
    const done = { ...fourTasks((from) => photos(10, from)), green_deal_photos: { done: true } };
    // Ticking something else on a photo task, photos unchanged: fine.
    const ticked = { ...done, labelling: { ...done.labelling, checked: { isolators: true } } };
    assert.deepEqual(checkPhotoSave(done, ticked, ["labelling"]), { removedIds: [] });
    // Adding, removing or un-approving: refused.
    const added = { ...done, cleanup: { photos: [...done.cleanup.photos, ...photos(1, 399, false)] } };
    assert.equal(checkPhotoSave(done, added, ["cleanup"]).status, 409);
    const removed = { ...done, cleanup: { photos: done.cleanup.photos.slice(1) } };
    assert.equal(checkPhotoSave(done, removed, ["cleanup"]).status, 409);
    const unapproved = { ...done, installation: { photos: done.installation.photos.map((p, i) => (i ? p : { ...p, valid: false })) } };
    assert.match(checkPhotoSave(done, unapproved, ["installation"]).message, /Reopen the check first/);
    // Extra materials are not part of the check.
    const extras = { ...done, extra_materials: { photos: photos(2, 900) } };
    assert.deepEqual(checkPhotoSave(done, extras, ["extra_materials"]), { removedIds: [] });
    // Reopening the check, then changing the photos: fine.
    const reopened = { ...done, green_deal_photos: { done: false } };
    const changed = { ...reopened, cleanup: { photos: [...done.cleanup.photos, ...photos(1, 399, false)] } };
    assert.deepEqual(checkPhotoSave(reopened, changed, ["cleanup"]), { removedIds: [] });
});

test("the crew form is told when the photos are locked", () => {
    const tasks = { green_deal_photos: { done: true } };
    assert.equal(photosLockedFor(tasks, "installation"), true);
    assert.equal(photosLockedFor(tasks, "extra_materials"), false);
    assert.equal(photosLockedFor({}, "installation"), false);
    assert.match(lockedMessage(tasks, "cleanup"), /site clean-up photos for Green Deal/);
    assert.equal(lockedMessage({}, "cleanup"), "");
});

test("photo ids ignore junk", () => {
    assert.deepEqual([...photoIdsOf({ installation: { photos: [{ id: 4 }, { id: "x" }, null, { id: -1 }] }, labelling: { photos: "no" } })], [4]);
});
