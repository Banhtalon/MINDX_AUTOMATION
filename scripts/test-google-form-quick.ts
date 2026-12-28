import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-quick-form-"));
Object.assign(process.env, {
  MINDX_DATA_DIR: root, MINDX_DB_PATH: path.join(root, "test.db"),
  MINDX_PLAYWRIGHT_AUTH_DIR: path.join(root, "unused"), ALLOWED_LOCAL_DIRS: root,
  MINDX_GOOGLE_FORM_ALLOW_LOCAL_TEST: "1", MINDX_DISABLE_SCHEDULER: "1",
  HEADLESS_MODE: "false",
});

// A hidden Next button survives each transition, as on some multi-section forms.
function fixture() {
  const questions = Array.from({length: 12}, (_, i) => {
    const control = i === 2 ? '<select><option>Campus</option></select>' :
      i === 11 ? '<textarea></textarea>' :
      i === 0 || i === 1 || i === 7 ? '<input type="text">' :
      `<button type="button" role="radio" aria-label="Option ${i}" aria-checked="false"
        onclick="this.setAttribute('aria-checked','true')">Option ${i}</button>`;
    // The author typed a star in the title and Google adds its own required marker.
    const title = i === 7 ? `<b>Field ${i} *</b>` : `Field ${i}`;
    const note = i === 11 ? '<div>Optional description outside the heading</div>' : '';
    return `<div role="listitem"><div role="heading">${title}<span aria-hidden="true"> *</span></div>${note}${control}</div>`;
  });
  return `<!doctype html><meta charset="utf-8"><form method="POST" action="formResponse">
    ${[[0,3],[3,8],[8,12]].map(([start,end],i) => `<section ${i ? "hidden" : ""}>
      ${questions.slice(start,end).join("")}
      ${i < 2 ? '<button type="button" onclick="this.parentNode.nextElementSibling.hidden=false;this.parentNode.hidden=true">Next</button>' :
        '<button type="submit">Submit</button>'}</section>`).join("")}
    <input type="hidden" name="data">
    </form><script>document.querySelector("form").onsubmit = function(){
      this.elements.data.value = JSON.stringify([...document.querySelectorAll('[role=listitem]')].map(row=>{
        const el=row.lastElementChild;
        return el.getAttribute('role')==='radio' ? el.getAttribute('aria-checked')==='true' && el.getAttribute('aria-label') : el.value;
      }));
    }</script>`;
}

const received: string[][] = [];
const server = http.createServer((req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  if (req.method === "GET") return res.end(fixture());
  let data = "";
  req.on("data", chunk => data += chunk);
  req.on("end", () => {
    received.push(JSON.parse(new URLSearchParams(data).get("data") || "[]"));
    res.end('<div data-confirmation-page="true">Recorded</div>');
  });
});

async function run() {
  const { googleFormRepo: repo, toGoogleFormProfileDto, toGoogleFormMappingDto, getDb, closeDb } = await import("../src/lib/db/sqlite");
  const { initializeOutboundDispatchGuard } = await import("../src/lib/db/sqlite-backup");
  const { lmsHttpClient } = await import("../src/lib/lms/lms-http-client");
  const { currentFormWeek, quickFormRevision, ZALO_SURVEY_KEY } = await import("../src/lib/google-form/quick-form");
  const { readZaloLocks, zaloLockFile, zaloLockKey } = await import("../src/lib/google-form/zalo-locks");
  const { POST } = await import("../src/app/api/google-form/quick/route");
  const { taskQueue } = await import("../src/lib/queue/task-queue");
  const { chromium } = await import("playwright");
  const originalLaunch = chromium.launch.bind(chromium);
  const headless: boolean[] = [];
  chromium.launch = opts => {
    headless.push(opts?.headless === true);
    assert.equal(opts?.headless, true);
    return originalLaunch(opts);
  };
  const cls = { id:"cls01", name:"VT-TEST01", status:"Running", course:{id:"course01",name:"Test"}, centre:{id:"test",code:"205ALHP"} };
  Object.assign(lmsHttpClient, {
    getValidTokenRecord: async () => ({}),
    listClasses: async () => ({ total:1, data:[cls] }),
    getClassById: async () => ({ clsPayload:{...cls, students:[1,2,3,4].map(i => ({
      student:{id:"s"+i, fullName:"STUDENT_"+i}, activeInClass:i!==3,
    }))}}),
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const formId = "quick_test";
    const formUrl = `http://127.0.0.1:${address.port}/forms/d/e/${formId}/viewform`;
    const { profile } = repo.saveProfile({ profileKey: ZALO_SURVEY_KEY, formId, formUrl, isActive:true,
      studentNameQuestion:"Field 0", classCodeQuestion:"Field 1" });
    const values: string[] = [];
    for(let i=2;i<12;i++) {
      const value = i===2 ? "Campus" : i===7 || i===11 ? "Phản hồi mẫu" : "Option "+i;
      values.push(value);
      repo.addMapping({profileId:profile.id, question:"Field "+i, value, sortOrder:i,
        fieldType:i===2?"select":i===7||i===11?"text":"radio"});
    }
    getDb().prepare("UPDATE google_form_profiles SET isActive = (id = ?)").run(profile.id);
    const active = toGoogleFormProfileDto(profile);
    const revision = quickFormRevision(active,repo.listMappings(profile.id).map(toGoogleFormMappingDto));
    const send = (overrides:Record<string,unknown>={}) => POST(new Request("http://127.0.0.1:3000/api/google-form/quick",{
      method:"POST", headers:{host:"127.0.0.1:3000",origin:"http://127.0.0.1:3000","content-type":"application/json"},
      body:JSON.stringify({classCodes:[cls.name],periodKey:currentFormWeek(),revision,confirmApproval:true,
        requestIdempotencyKey:crypto.randomUUID(), ...overrides}),
    }));
    assert.equal((await send()).status,423);
    initializeOutboundDispatchGuard({initializedBy:"test",confirmInitialized:true});
    assert.equal((await send({revision:"stale"})).status,409);
    assert.equal((await send({confirmApproval:false})).status,400);
    assert.equal((await send({classCodes:[]})).status,400);
    assert.equal(readZaloLocks().size, 0);
    fs.writeFileSync(zaloLockFile(), "invalid");
    assert.equal((await send()).status, 409);
    fs.writeFileSync(zaloLockFile(), JSON.stringify([
      zaloLockKey(formId, currentFormWeek(), cls.name, " student_4 "),
      zaloLockKey(formId, "2020-W02", cls.name, "STUDENT_1"),
      zaloLockKey("other", currentFormWeek(), cls.name, "STUDENT_2"),
    ]));
    assert.equal(received.length,0);
    const response=await send({students:[{studentName:"UNTRUSTED"}]});
    const result=await response.json();
    assert.equal(response.status,200,result.error);
    assert.equal(result.batch.totalRows,2);
    assert.equal(result.skipped, 1);
    assert.equal(received.length,0);
    const id=result.batch.batchId;
    const until=Date.now()+60000;
    while (["APPROVED","RUNNING"].includes(repo.getBatch(id)!.status) && Date.now()<until) {
      await new Promise(resolve=>setTimeout(resolve,150));
    }
    const rows=repo.listSubmissions({batchId:id});
    assert.equal(repo.getBatch(id)?.status,"COMPLETED",JSON.stringify(rows.map(r=>r.message)));
    assert.deepEqual(headless,[true]);
    assert.deepEqual(received,[1,2].map(i=>["STUDENT_"+i,cls.name,...values]));
    assert.equal((await send()).status,409);
    assert.equal(received.length,2);

    // Finding #7: Cache-Control: no-store on localErr & invalid JSON
    const remoteErr = await POST(new Request("http://192.168.1.99:3000/api/google-form/quick", {
      method: "POST", headers: { host: "192.168.1.99:3000", "content-type": "application/json" }, body: "{}",
    }));
    assert.equal(remoteErr.status, 403);
    assert.equal(remoteErr.headers.get("cache-control"), "no-store");
    const badJsonErr = await POST(new Request("http://127.0.0.1:3000/api/google-form/quick", {
      method: "POST", headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json" },
      body: "{not-json",
    }));
    assert.equal(badJsonErr.status, 400);
    assert.equal(badJsonErr.headers.get("cache-control"), "no-store");

    // Finding #7: quickFormRevision changes when mapping value or profile fields change (even with same updatedAt)
    const currentMappings = repo.listMappings(profile.id).map(toGoogleFormMappingDto);
    const revBase = quickFormRevision(active, currentMappings);
    const revChangedVal = quickFormRevision(active, currentMappings.map((m, idx) => idx === 0 ? { ...m, value: "Other Campus" } : m));
    const revChangedUrl = quickFormRevision({ ...active, formUrl: active.formUrl + "?hl=vi" }, currentMappings);
    const revChangedMap = quickFormRevision({ ...active, campusAutoMap: { VT: "Changed" } }, currentMappings);
    assert.notEqual(revChangedVal, revBase, "quickFormRevision must change when mapping value changes");
    assert.notEqual(revChangedUrl, revBase, "quickFormRevision must change when formUrl changes");
    assert.notEqual(revChangedMap, revBase, "quickFormRevision must change when campusAutoMap changes");

    // Finding #7: Allow 9 mappings (not hardcoded 10) & reject stale revision if mapping value changes in DB
    const lastMapping = currentMappings[currentMappings.length - 1];
    repo.deleteMapping(lastMapping.id, profile.id);
    const nineMappings = repo.listMappings(profile.id).map(toGoogleFormMappingDto);
    assert.equal(nineMappings.length, 9);
    const revNine = quickFormRevision(active, nineMappings);
    // Use a fresh class VT-TEST02 so previous VT-TEST01 locks don't interfere
    const cls2 = { id: "cls02", name: "VT-TEST02", status: "Running", course: { id: "course01", name: "Test" }, centre: { id: "test", code: "205ALHP" } };
    Object.assign(lmsHttpClient, {
      listClasses: async () => ({ total: 1, data: [cls2] }),
      getClassById: async () => ({ clsPayload: { ...cls2, students: [{ student: { id: "s20", fullName: "STUDENT_20" }, activeInClass: true }] } }),
    });
    // Mutate mapping value in DB while keeping updatedAt untouched -> old revNine MUST fail 409!
    const origVal0 = nineMappings[0].value;
    getDb().prepare("UPDATE google_form_mappings SET value = ? WHERE id = ?").run("Campus Changed", nineMappings[0].id);
    assert.equal((await send({ classCodes: [cls2.name], revision: revNine })).status, 409);
    getDb().prepare("UPDATE google_form_mappings SET value = ? WHERE id = ?").run(origVal0, nineMappings[0].id);
    // Now submit with 9 mappings & matching revNine -> MUST succeed 200!
    const res9 = await send({ classCodes: [cls2.name], revision: revNine });
    const json9 = await res9.json();
    assert.equal(res9.status, 200, json9.error);
    const until9 = Date.now() + 60000;
    while (["APPROVED", "RUNNING"].includes(repo.getBatch(json9.batch.batchId)!.status) && Date.now() < until9) {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.equal(repo.getBatch(json9.batch.batchId)?.status, "COMPLETED");
    assert.equal(received.length, 3);

    // Finding #3 + Verifier P1: Tier-1 idempotency replay in /api/google-form/quick while PENDING & after COMPLETED!
    const cls3 = { id: "cls03", name: "VT-TEST03", status: "Running", course: { id: "course01", name: "Test" }, centre: { id: "test", code: "205ALHP" } };
    let lmsFetchCallsCls3 = 0;
    Object.assign(lmsHttpClient, {
      listClasses: async () => { lmsFetchCallsCls3 += 1; return { total: 1, data: [cls3] }; },
      getClassById: async () => ({ clsPayload: { ...cls3, students: [{ student: { id: "s30", fullName: "STUDENT_30" }, activeInClass: true }] } }),
    });
    let releaseBlocker!: () => void;
    const blockerDone = new Promise<void>(r => { releaseBlocker = r; });
    const blockerTask = taskQueue.enqueue({
      id: "quick-pending-blocker", jobType: "CUSTOM", description: "Hold queue for PENDING lock test",
      execute: async () => { await blockerDone; return "ok"; },
    });
    const k1 = "quick-tier1-replay-k1";
    const resPending1 = await send({ classCodes: [cls3.name], revision: revNine, requestIdempotencyKey: k1 });
    const jsonPending1 = await resPending1.json();
    assert.equal(resPending1.status, 200, jsonPending1.error);
    assert.equal(jsonPending1.replayed, false);
    assert.equal(repo.listSubmissions({ batchId: jsonPending1.batch.batchId })[0].status, "PENDING");
    const lmsCallsAfterFirst = lmsFetchCallsCls3;
    // Same K1 while Batch #1 is PENDING -> MUST return 200 replayed: true with same batchId and 0 extra LMS calls!
    const resReplayPending = await send({ classCodes: [cls3.name], revision: revNine, requestIdempotencyKey: k1 });
    const jsonReplayPending = await resReplayPending.json();
    assert.equal(resReplayPending.status, 200, jsonReplayPending.error);
    assert.equal(jsonReplayPending.replayed, true);
    assert.equal(jsonReplayPending.batch.batchId, jsonPending1.batch.batchId);
    assert.equal(lmsFetchCallsCls3, lmsCallsAfterFirst, "Tier-1 quick replay must make 0 LMS calls");
    // Reusing K1 with DIFFERENT classCodes -> MUST return 409!
    const resConflictDiffClass = await send({ classCodes: [cls2.name], revision: revNine, requestIdempotencyKey: k1 });
    assert.equal(resConflictDiffClass.status, 409, "Reusing K1 with different classCodes must return 409");
    // New key K2 while Batch #1 is still PENDING -> MUST return 409!
    const resPendingDup = await send({ classCodes: [cls3.name], revision: revNine, requestIdempotencyKey: "quick-tier1-new-key-k2" });
    assert.equal(resPendingDup.status, 409, "Concurrent quick submit with new key while earlier row is PENDING must return 409");
    // Cancel queued batch #1 via stopQueue -> release blocker -> verify CANCELLED_NOT_STARTED unlocks retry!
    taskQueue.stopQueue();
    releaseBlocker();
    await blockerTask;
    await new Promise(r => setTimeout(r, 150));
    assert.equal(repo.getBatch(jsonPending1.batch.batchId)?.status, "CANCELLED");
    taskQueue.resumeQueue();
    const k3 = "quick-tier1-after-cancel-k3";
    const resPendingRetry = await send({ classCodes: [cls3.name], revision: revNine, requestIdempotencyKey: k3 });
    const jsonPendingRetry = await resPendingRetry.json();
    assert.equal(resPendingRetry.status, 200, jsonPendingRetry.error);
    assert.equal(jsonPendingRetry.replayed, false);
    const until3 = Date.now() + 60000;
    while (["APPROVED", "RUNNING"].includes(repo.getBatch(jsonPendingRetry.batch.batchId)!.status) && Date.now() < until3) {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.equal(repo.getBatch(jsonPendingRetry.batch.batchId)?.status, "COMPLETED");
    assert.equal(received.length, 4);
    // Same K3 AFTER Batch #2 COMPLETED -> MUST STILL replay 200 with same batchId, replayed: true & 0 extra LMS calls!
    const lmsCallsAfterComplete = lmsFetchCallsCls3;
    const resReplayCompleted = await send({ classCodes: [cls3.name], revision: revNine, requestIdempotencyKey: k3 });
    const jsonReplayCompleted = await resReplayCompleted.json();
    assert.equal(resReplayCompleted.status, 200, jsonReplayCompleted.error);
    assert.equal(jsonReplayCompleted.replayed, true);
    assert.equal(jsonReplayCompleted.batch.batchId, jsonPendingRetry.batch.batchId);
    assert.equal(lmsFetchCallsCls3, lmsCallsAfterComplete, "Post-completion Tier-1 quick replay must make 0 LMS calls");
    assert.equal(received.length, 4);

    // Finding #7: 0 mappings MUST still be rejected with 409!
    for (const m of nineMappings) repo.deleteMapping(m.id, profile.id);
    const revZero = quickFormRevision(active, []);
    assert.equal((await send({ classCodes: [cls3.name], revision: revZero })).status, 409);

    assert.equal(fs.existsSync(path.join(root,"unused")),false);
    console.log("PASS quick submit: hidden Chromium, 2 new, 1 inactive, 1 Zalo lock, 3 pages, 12 exact fields, duplicate/PENDING blocked, 9-mapping & revision checks");
  } finally {
    chromium.launch=originalLaunch;
    server.close();
    closeDb();
    fs.rmSync(root,{recursive:true,force:true});
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
