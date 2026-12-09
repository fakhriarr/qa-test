import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import ExcelJS from "exceljs";
import { automationTokens, automationSourceUrl, verifyAutomationSource, verifyAutomationCallback,
  buildAutomationDispatch, sendAutomationDispatch } from "../src/server/automation-webhook";
import { validateAutomationArtifact } from "../src/server/automation-artifacts";
import { automationCallback } from "../src/contracts/automation";
import { databaseFault } from "../src/server/database-errors";

const config = { webhookUrl:"https://receiver.example.invalid/",webhookSecret:"unit-test",callbackKeyMaterial:Buffer.from("unit-test-callback") };
const origin = "https://dashboard.example.invalid";
const runId = randomUUID(), executionId = randomUUID(), now = 1700000000000;
const tokens = automationTokens(config.callbackKeyMaterial,runId,executionId);
const target = "https://staging.example.org/";
const input = { runId,executionId,environment:"production" as const,targetUrl:target,scopeUrls:[target],
  securityPolicy:{ mode:"readonly" as const,allowFormSubmit:false },prohibitions:"",note:"",
  sourceFile:{fileName:"test.csv",sha256:"a".repeat(64)},selectedCases:[{caseKey:"TC-1"}],allCasesSelected:false };
const digest = (b:Buffer) => createHash("sha256").update(b).digest("hex");

test("dispatch signs the exact body, restricts production, and bounds the wire payload",async () => {
  const d = buildAutomationDispatch(origin,config,input,now);
  const deliveryId = "qa-automation:"+runId+":"+executionId;
  assert.equal(d.headers["x-openbot-delivery-id"],deliveryId);
  assert.equal(d.headers["x-openbot-signature"],"sha256="+createHmac("sha256",config.webhookSecret)
    .update("1700000000."+deliveryId+".").update(d.bodyBytes).digest("hex"));
  assert.equal(JSON.parse(d.rawBody).type,"qa.automation.dispatch");
  assert.ok(!d.rawBody.includes(tokens.storage));
  assert.throws(() => buildAutomationDispatch(origin,config,{...input,securityPolicy:{mode:"functional",allowFormSubmit:true}}));
  const large = {...input,selectedCases:Array.from({length:200},()=>({caseKey:"界".repeat(120)}))};
  const rejects = await sendAutomationDispatch(origin,config,large,async () => assert.fail("over-limit request sent"));
  assert.equal(rejects.outcome,"rejected");
  assert.equal(JSON.parse(buildAutomationDispatch(origin,config,{...large,allCasesSelected:true}).rawBody).data.selectedCases,null);
  assert.deepEqual(await sendAutomationDispatch(origin,config,input,async (_url, init) => {
    assert.equal(init?.method,"POST"); assert.equal(init?.redirect,"error"); assert.ok(init?.signal);
    return new Response(null,{status:202});
  }),{outcome:"accepted",status:202});
});
test("source signature expires at one hour and is bound to the run and attempt",() => {
  const url = new URL(automationSourceUrl(origin,tokens.source,runId,now));
  verifyAutomationSource(new Request(url),tokens.source,runId,now);
  assert.throws(()=>verifyAutomationSource(new Request(url),tokens.source,runId,now+3600000));
  assert.throws(()=>verifyAutomationSource(new Request(url),tokens.source,randomUUID(),now));
  url.searchParams.set("sig","0".repeat(64));
  assert.throws(()=>verifyAutomationSource(new Request(url),tokens.source,runId,now));
  verifyAutomationSource(new Request(origin,{headers:{authorization:"Bearer "+tokens.source}}),tokens.source,runId,now);
  const retry = automationTokens(config.callbackKeyMaterial,runId,randomUUID());
  assert.notEqual(retry.source,tokens.source); assert.notEqual(retry.callback,tokens.callback);
  assert.notEqual(tokens.upload("updated_workbook"),tokens.upload("playwright_bundle"));
});
test("callback authenticates raw body, timestamp and attempt before application",() => {
  const raw = Buffer.from(JSON.stringify({schemaVersion:1,runId,executionId,status:"running"}));
  assert.ok(automationCallback.safeParse(JSON.parse(raw.toString())).success);
  const timestamp = String(now/1000);
  const headers = new Headers({"x-qa-timestamp":timestamp,"x-qa-signature":"sha256="+createHmac("sha256",tokens.callback).update(timestamp+".").update(raw).digest("hex")});
  verifyAutomationCallback(headers,tokens.callback,raw,now+300000);
  assert.throws(()=>verifyAutomationCallback(headers,tokens.callback,raw,now+301000));
  assert.throws(()=>verifyAutomationCallback(headers,tokens.callback,Buffer.concat([raw,Buffer.from(" ")]),now));
  assert.throws(()=>verifyAutomationCallback(headers,automationTokens(config.callbackKeyMaterial,runId,randomUUID()).callback,raw,now));
  assert.equal(databaseFault({code:"PT409",message:"EXECUTION_CONFLICT"}).status,409);
});
test("artifact admission checks content, path, checksum and size before storage",async () => {
  const w = new ExcelJS.Workbook(); w.addWorksheet("Results");
  const x = Buffer.from(await w.xlsx.writeBuffer());
  assert.match(validateAutomationArtifact("updated_workbook","result.xlsx",x,digest(x)),/spreadsheet/);
  assert.equal(validateAutomationArtifact("playwright_bundle","bundle.zip",x,digest(x)),"application/zip");
  for (const [file,member,replacement] of [
    ["bundle.zip","xl/workbook.xml","../workbook.xml"],["result.xlsx","xl/workbook.xml","xl/vbaFileX.bin"],
  ] as const) {
    const bad=Buffer.from(x);
    for(let i=bad.indexOf(member);i>=0;i=bad.indexOf(member,i+member.length)) bad.write(replacement,i,"utf8");
    assert.throws(()=>validateAutomationArtifact(file==="bundle.zip"?"playwright_bundle":"updated_workbook",file,bad,digest(bad)));
  }
  const spec = Buffer.from("export {}");
  assert.match(validateAutomationArtifact("playwright_bundle","a.spec.ts",spec,digest(spec)),/text\/plain/);
  for(const bad of [Buffer.from([0]),Buffer.from([0xff]),Buffer.alloc(5*1024*1024+1)]) {
    assert.throws(()=>validateAutomationArtifact("playwright_bundle","a.spec.ts",bad,digest(bad)));
  }
  assert.throws(()=>validateAutomationArtifact("playwright_bundle","a.spec.ts",spec,"b".repeat(64)));
});
