import {it,expect} from "vitest";
import {TurnOrchestrator} from "../src/orchestrator.js";
import {Transcript} from "../src/transcript.js";
import {provider,call,text,summary,cachedReader} from "./compactionReview.helpers.js";
it("does not memoize a restore that was discarded for exceeding the carry budget",async()=>{
 const tool=cachedReader("FILE-CONTENT-".repeat(500));
 const {generate,sent}=provider([{message:call("a"),promptTokens:8500},{message:text(summary)},{message:call("b")},{message:text("done")}]);
 const o=new TurnOrchestrator({generate,tools:[tool],transcript:new Transcript(),systemMessage:"rules",getContextSize:()=>10000,contextHandoff:{triggerRatio:.8,style:"compact",keepRecentRatio:0,restoreRatio:.001}});
 await o.runTurn("finish");
 expect(sent[3]!.at(-1)!.content).toContain("FILE-CONTENT-");
});
it("does not keep a repeat-read pointer without the text it refers to",async()=>{
 const tool=cachedReader("ACTUAL-CURRENT-TEXT");
 const {generate,sent}=provider([{message:call("a"),promptTokens:4000},{message:call("b"),promptTokens:8500},{message:text(summary)},{message:text("done")}]);
 await new TurnOrchestrator({generate,tools:[tool],transcript:new Transcript(),systemMessage:"rules",getContextSize:()=>10000,contextHandoff:{triggerRatio:.8,style:"compact"}}).runTurn("finish");
 expect(JSON.stringify(sent[3])).toContain("ACTUAL-CURRENT-TEXT");
});
