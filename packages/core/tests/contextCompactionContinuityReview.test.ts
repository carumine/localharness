import {it,expect} from "vitest";
import {ContextHandoffController} from "../src/turn/contextHandoff.js";
import {Transcript} from "../src/transcript.js";
const usage={used:8500,contextSize:10000};
function changed(t:Transcript,path:string,operation:"update"|"delete",observed=false){t.append({type:"tool_call_finished",callId:"x",outcome:{status:"succeeded",observations:[],changedPaths:[{path,operation,expectedKind:"file"}],...(observed?{changedPathsOrigin:"observed" as const}:{}),verification:{status:"success",details:"ok"}}});}
it("carries command-observed changes in compact style, explicitly unverified",()=>{
 const t=new Transcript(); changed(t,"command-output.ts","update",true);
 const c=new ContextHandoffController({triggerRatio:.8});c.collect(t.all());
 expect(c.compose(undefined,usage,undefined,undefined,{style:"compact"})).toContain("command-output.ts (update)");
});
it("removes a file deleted by a command from restore candidates",()=>{
 const t=new Transcript();changed(t,"gone.ts","update");changed(t,"gone.ts","delete",true);
 const c=new ContextHandoffController({triggerRatio:.8});c.collect(t.all());
 expect(c.recentFiles()).not.toContain("gone.ts");
});
it("keeps the original goal when more than six user messages were collected",()=>{
 const t=new Transcript(); for(const text of ["ORIGINAL-OBJECTIVE",...Array.from({length:7},(_,i)=>`steering ${i}`)]) t.append({type:"user_message",text});
 const c=new ContextHandoffController({triggerRatio:.8});c.collect(t.all());
 expect(c.compose(undefined,usage,undefined,undefined,{style:"compact"})).toContain("ORIGINAL-OBJECTIVE");
});
it("preserves verified changes when a compacted session is resumed and compacted again",()=>{
 const t=new Transcript();changed(t,"modified.ts","update");
 const c=new ContextHandoffController({triggerRatio:.8});c.collect(t.all());
 const m=c.compose(undefined,usage,undefined,undefined,{style:"compact"});
 const resumed=new ContextHandoffController({triggerRatio:.8},[{role:"user",content:m}]);
 expect(resumed.compose(undefined,usage,undefined,undefined,{style:"compact"})).toContain("modified.ts (update)");
});
