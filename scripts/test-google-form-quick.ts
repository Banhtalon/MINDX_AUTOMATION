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
    assert.equal(fs.existsSync(path.join(root,"unused")),false);
    console.log("PASS quick submit: hidden Chromium, 2 new, 1 inactive, 1 Zalo lock, 3 pages, 12 exact fields, duplicate blocked");
  } finally {
    chromium.launch=originalLaunch;
    server.close();
    closeDb();
    fs.rmSync(root,{recursive:true,force:true});
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
